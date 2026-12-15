import { prng } from '@miso.ai/lorem';

// Deferred mode: API methods return what an asynchronous client would get — a
// promise, or an async iterator for the polling ones — and a call made with a
// `key` in its trailing options argument has its responses held until they are
// released through the Deferral, by that key. Meant for tests, which then need
// neither to wait nor to race, and fully control the order responses arrive in.
//
// * A held promise settles on the advance of its key.
// * A held iterator gets one poll per advance of its key.
// * Calls sharing a key are served in the order they were made, each one until
//   it is exhausted.
// * A call made without a key is not held: its promise is settled already, and
//   its iterator polls on demand.
//
// A request takes effect when the method is called; advancing only delivers
// its outcome, which is a rejection if the request failed.

// How advanceAny() picks: responses come back in the order their requests were
// made, except that a request is slow now and then, and comes back as if it
// had been made a few requests later.
const SLOW_RATE = 0.2;
const SLOW_DELAY = [2, 5]; // in requests

export class Deferral {

  constructor({ seed } = {}) {
    this._controls = new Map(); // key -> controls of the held calls, in call order
    this._prng = prng({ seed });
    this._arrivals = 0;
  }

  // Delivers the next response held under the key. Returns false if there was
  // nothing left to deliver, true otherwise.
  advance(key) {
    const control = this._head(key);
    if (!control) {
      return false;
    }
    control.advance();
    if (control.exhausted) {
      this._head(key); // drops it
    } else {
      // a poll done: the next one is a request of its own
      this._schedule(control);
    }
    return true;
  }

  // Delivers one of the held responses, picked the way a real server would
  // answer: mostly in the order of the requests, with an occasional slow one
  // overtaken by a few made after it. The pick is pseudo-random, reproducible
  // by the seed. Calls sharing a key are still served in the order they were
  // made. Returns the key of the delivered response, or undefined if nothing
  // was held.
  advanceAny() {
    let picked;
    for (const key of [...this._controls.keys()]) {
      const control = this._head(key);
      if (control && (!picked || isDueBefore(control, picked.control))) {
        picked = { key, control };
      }
    }
    if (!picked) {
      return undefined;
    }
    this.advance(picked.key);
    return picked.key;
  }

  // The control next in line for the key, dropping the exhausted ones
  _head(key) {
    const controls = this._controls.get(key);
    while (controls && controls.length && controls[0].exhausted) {
      controls.shift();
    }
    if (controls && !controls.length) {
      this._controls.delete(key);
    }
    return controls && controls[0];
  }

  // Ranks a request among the held ones for advanceAny(): by arrival, pushed
  // back if it happens to be slow
  _schedule(control) {
    control.arrival = this._arrivals++;
    control.due = control.arrival +
      (this._prng.randomBool(SLOW_RATE) ? this._prng.randomInt(...SLOW_DELAY) : 0);
  }

  // Whether every response held under the key has been delivered, which is
  // also the case of a key nothing was ever held under.
  exhausted(key) {
    const controls = this._controls.get(key);
    return !controls || controls.every(({ exhausted }) => exhausted);
  }

  // Runs fn right away, and returns a promise of its outcome, pending until
  // the key is advanced.
  promise(key, fn) {
    let outcome;
    try {
      outcome = { value: fn() };
    } catch (error) {
      outcome = { error };
    }
    let exhausted = false;
    let advance;
    const promise = new Promise((resolve, reject) => {
      advance = () => {
        if (exhausted) {
          return false;
        }
        exhausted = true;
        'error' in outcome ? reject(outcome.error) : resolve(outcome.value);
        return true;
      };
    });
    this._hold(key, {
      advance,
      get exhausted() {
        return exhausted;
      },
    });
    return promise;
  }

  // Returns an async iterator of polls, each one being a call to fn made when
  // the key is advanced. Polls released ahead of their next() are kept in
  // order. The iteration ends after the poll isLastPoll() holds for, or a
  // failed one.
  polls(key, fn, isLastPoll) {
    const held = key !== undefined;
    const released = []; // outcomes waiting for a next()
    const pending = [];  // next() calls waiting for an advance
    let exhausted = false;

    function settle({ resolve, reject }, outcome) {
      'error' in outcome ? reject(outcome.error) : resolve(outcome.result);
    }

    function end() {
      exhausted = true;
      for (const request of pending.splice(0)) {
        request.resolve({ done: true, value: undefined });
      }
    }

    function advance() {
      if (exhausted) {
        return false;
      }
      let outcome;
      let last = true;
      try {
        const value = fn();
        last = !!isLastPoll(value);
        outcome = { result: { done: false, value } };
      } catch (error) {
        outcome = { error };
      }
      pending.length ? settle(pending.shift(), outcome) : released.push(outcome);
      if (last) {
        end();
      }
      return true;
    }

    this._hold(key, {
      advance,
      get exhausted() {
        return exhausted;
      },
    });

    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        if (!held && !released.length) {
          advance();
        }
        return new Promise((resolve, reject) => {
          if (released.length) {
            settle({ resolve, reject }, released.shift());
          } else if (exhausted) {
            resolve({ done: true, value: undefined });
          } else {
            pending.push({ resolve, reject });
          }
        });
      },
      // the consumer stopped iterating: nothing is left to deliver
      return(value) {
        released.length = 0;
        end();
        return Promise.resolve({ done: true, value });
      },
    };
  }

  _hold(key, control) {
    if (key === undefined) {
      // not held: delivered right away, or on demand for polls
      control.advance();
      return;
    }
    this._schedule(control);
    if (!this._controls.has(key)) {
      this._controls.set(key, []);
    }
    this._controls.get(key).push(control);
  }

}

function isDueBefore(a, b) {
  return a.due < b.due || (a.due === b.due && a.arrival < b.arrival);
}

// Wraps an API object so that its public methods are deferred. `polling` maps
// the name of a polling method to a predicate telling its last response.
// Members prefixed with an underscore are internal and pass through untouched,
// and methods keep running against the raw target, so calls among API objects
// are unaffected.
export function deferred(target, deferral, { polling = {} } = {}) {
  const members = new Map();
  return new Proxy(target, {
    get(target, name) {
      const value = target[name];
      if (typeof name !== 'string' || name.startsWith('_') || name === 'constructor') {
        return value;
      }
      if (!members.has(name)) {
        members.set(name, wrap(target, deferral, value, polling[name]));
      }
      return members.get(name);
    },
  });
}

function wrap(target, deferral, value, isLastPoll) {
  if (typeof value === 'function') {
    return isLastPoll ?
      (...args) => deferral.polls(keyOf(args), () => value.apply(target, args), isLastPoll) :
      (...args) => deferral.promise(keyOf(args), () => value.apply(target, args));
  }
  // nested API objects, like ask.userHistory
  return value && typeof value === 'object' ? deferred(value, deferral) : value;
}

// The key is read from the last argument, as methods differ in how many
// arguments precede their options.
function keyOf(args) {
  const options = args[args.length - 1];
  return options && typeof options === 'object' && !Array.isArray(options) ? options.key : undefined;
}
