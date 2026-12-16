import { prng } from '@miso.ai/lorem';

// Deferred mode: API methods return what an asynchronous client would get — a
// promise, or an async iterator for the polling ones — and a call made with a
// `key` in its trailing options argument has its responses held until they are
// released through the Deferral, by that key. Meant for tests, which then need
// neither to wait nor to race, and fully control the order responses arrive in.
//
// * A held promise settles on the advance of its key.
// * A held iterator has each next() answered by one advance of its key.
// * Calls sharing a key are served in the order they were made.
// * A call made without a key is not held: its promise is settled already, and
//   its iterator polls on demand.
//
// A request takes effect, and its response is made, when the request is made:
// the call of the method, or of next() for a poll. Advancing only delivers the
// response, which is a rejection if the request failed. A response delivered
// late is thus as stale as it would be coming from a real server.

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
  // none, true otherwise.
  advance(key) {
    const control = this._next(key);
    return !!control && control.advance();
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
      const control = this._next(key);
      if (control && (!picked || isDueBefore(control.rank, picked.control.rank))) {
        picked = { key, control };
      }
    }
    if (!picked) {
      return undefined;
    }
    picked.control.advance();
    return picked.key;
  }

  // Whether the calls made with the key have had all their responses
  // delivered, which is also the case of a key no call was made with. A
  // polling call is exhausted once its last poll is delivered.
  exhausted(key) {
    const controls = this._controls.get(key);
    return !controls || controls.every(({ exhausted }) => exhausted);
  }

  // Runs fn right away, and returns a promise of its outcome, pending until
  // the key is advanced.
  promise(key, fn) {
    const outcome = attempt(fn);
    if (key === undefined) {
      return 'error' in outcome ? Promise.reject(outcome.error) : Promise.resolve(outcome.value);
    }
    const rank = this._rank();
    let exhausted = false;
    return new Promise((resolve, reject) => {
      this._hold(key, {
        advance: () => {
          if (exhausted) {
            return false;
          }
          exhausted = true;
          'error' in outcome ? reject(outcome.error) : resolve(outcome.value);
          return true;
        },
        get rank() {
          return exhausted ? undefined : rank;
        },
        get exhausted() {
          return exhausted;
        },
      });
    });
  }

  // Returns an async iterator of polls. Each next() is a request: it calls fn
  // right away, and its outcome is held until the key is advanced. The
  // iteration ends after the poll isLastPoll() holds for, or a failed one.
  polls(key, fn, isLastPoll) {
    const held = key !== undefined;
    const requests = [];  // polls made, held until advanced
    const trailing = [];  // next() calls made after the last poll, waiting for the end
    let ended = false;     // the last poll is made
    let exhausted = false; // and delivered
    const done = value => ({ done: true, value });

    const end = () => {
      ended = exhausted = true;
      for (const { resolve } of [...requests.splice(0), ...trailing.splice(0)]) {
        resolve(done());
      }
    };

    const advance = () => {
      const request = requests.shift();
      if (!request) {
        return false;
      }
      const { outcome, last, resolve, reject } = request;
      'error' in outcome ? reject(outcome.error) : resolve({ done: false, value: outcome.value });
      if (last) {
        end();
      }
      return true;
    };

    const request = (resolve, reject) => {
      if (exhausted) {
        resolve(done());
        return;
      }
      if (ended) {
        trailing.push({ resolve });
        return;
      }
      const outcome = attempt(fn);
      const last = 'error' in outcome || !!isLastPoll(outcome.value);
      ended = last;
      requests.push({ outcome, last, rank: held ? this._rank() : undefined, resolve, reject });
      if (!held) {
        advance();
      }
    };

    if (held) {
      this._hold(key, {
        advance,
        get rank() {
          return requests.length ? requests[0].rank : undefined;
        },
        get exhausted() {
          return exhausted;
        },
      });
    }

    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        return new Promise(request);
      },
      // the consumer stopped iterating: nothing is left to deliver
      return(value) {
        end();
        return Promise.resolve(done(value));
      },
    };
  }

  _hold(key, control) {
    if (!this._controls.has(key)) {
      this._controls.set(key, []);
    }
    this._controls.get(key).push(control);
  }

  // The first call made with the key that has a response held, dropping the
  // exhausted ones on the way
  _next(key) {
    const controls = this._controls.get(key);
    if (!controls) {
      return undefined;
    }
    const remaining = controls.filter(({ exhausted }) => !exhausted);
    remaining.length ? this._controls.set(key, remaining) : this._controls.delete(key);
    return remaining.find(({ rank }) => rank);
  }

  // Ranks a request among the held ones for advanceAny(): by arrival, pushed
  // back if it happens to be slow
  _rank() {
    const arrival = this._arrivals++;
    const due = arrival +
      (this._prng.randomBool(SLOW_RATE) ? this._prng.randomInt(...SLOW_DELAY) : 0);
    return { arrival, due };
  }

}

function attempt(fn) {
  try {
    return { value: fn() };
  } catch (error) {
    return { error };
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
