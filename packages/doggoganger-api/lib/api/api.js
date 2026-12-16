import { misoData } from '../data/index.js';
import { ApiContext } from './context.js';
import { Ask } from './ask.js';
import { Search } from './search.js';
import { Recommendation } from './recommendation.js';
import { Interactions } from './interactions.js';
import { Products } from './products.js';
import { deferred } from './deferred.js';
import { mockJwt, decodeJwt } from '../jwt.js';

const TOKEN_LIFETIME = 60 * 60; // seconds

export function api(options) {
  return new Api(options);
}

export class Api {

  constructor(options = {}) {
    const context = this._context = new ApiContext(options);
    // In deferred mode API methods return a promise, or an async iterator of
    // polls, whose responses can be held by key; see deferred.js
    const group = this.deferred ?
      (target, options) => deferred(target, context.deferral, options) : (target => target);
    this.ask = group(new Ask(context), { polling: { answer: ({ finished }) => finished } });
    this.search = group(new Search(context));
    this.recommendation = group(new Recommendation(context));
    this.interactions = group(new Interactions(context));
    this.products = group(new Products(context));
  }

  get deferred() {
    return !!this._context.options.deferred;
  }

  // admin: deferred mode ///

  // Delivers the next response held under the key: it settles the promise of
  // a call made with that key, or answers a next() of its iterator. Calls
  // sharing a key are served in the order they were made. Returns false if
  // no response was held, true otherwise.
  advance(key) {
    return this._context.deferral.advance(key);
  }

  // Delivers one of the held responses, picked the way a real server would
  // answer: mostly in the order of the requests, with an occasional slow one
  // overtaken by a few made after it. The pick is pseudo-random, reproducible
  // by the `seed` option the api was built with. Returns the key of the
  // delivered response, or undefined if nothing was held.
  advanceAny() {
    return this._context.deferral.advanceAny();
  }

  // Whether the calls made with the key have had all their responses
  // delivered; a polling call has once its last poll is delivered
  exhausted(key) {
    return this._context.deferral.exhausted(key);
  }

  // A promise held under the key like a response, for layers on top of the
  // api to hold what they answer by themselves. Not held, thus resolved
  // already, without a key or out of deferred mode.
  hold(key) {
    return this._context.deferral.promise(this.deferred ? key : undefined, () => {});
  }

  // The signed-in user, as a mocked JWT the client can decode for its claims.
  // `timestamp` (milliseconds) pins the issue time; it defaults to now so the
  // token reads as freshly issued and unexpired.
  me(options = {}) {
    return this.deferred ?
      this._context.deferral.promise(options.key, () => this._me(options)) : this._me(options);
  }

  _me({ seed, timestamp = Date.now() } = {}) {
    const { fields, prng } = misoData({ seed })._lorem;
    const name = fields.authors({ size: 1 })[0];
    const iat = Math.floor(timestamp / 1000);
    return {
      jwt: mockJwt({
        iss: 'doggoganger',
        sub: prng.uuid(),
        name,
        email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`,
        iat,
        exp: iat + TOKEN_LIFETIME,
        gen: this._context.generation,
      }),
    };
  }

  // Expire every token issued so far: later requests carrying one of them are
  // rejected with 401 until a token of the new generation is used. Returns the
  // new generation.
  bumpGeneration() {
    return this._context.bumpGeneration();
  }

  // Check the Authorization header value of a request, throwing a 401 error on
  // a token of a past generation. Lenient otherwise: no token means no check,
  // and a token without a generation (not issued by me(), or opaque) counts as
  // of generation 0 — accepted until the first bump.
  authorize(authorization) {
    if (!authorization) {
      return;
    }
    const token = authorization.replace(/^Bearer\s+/i, '');
    const claims = decodeJwt(token);
    const gen = claims && Number.isInteger(claims.gen) ? claims.gen : 0;
    if (gen < this._context.generation) {
      const error = new Error('Token expired');
      error.status = 401;
      throw error;
    }
  }

}
