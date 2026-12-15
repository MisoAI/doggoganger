import { version } from '@miso.ai/lorem';
import { responseFunction } from './route/utils.js';

export default async function fetch(api, url, options = {}) {
  try {
    return await _fetch(api, url, options);
  } catch (error) {
    if (!error.status) {
      throw error;
    }
    // an HTTP error by design (e.g. 401 on an expired token, 404 on an unknown
    // thread): answered as the server would, not as a network failure
    return new Response(JSON.stringify({
      doggoganger_version: version,
      errors: true,
      message: error.message || '',
    }), {
      status: error.status,
    });
  }
}

// With an api in deferred mode, a `key` option holds the response until that
// key is advanced on the api. This goes for requests rejected up front too
// (e.g. 401 on an expired token), so that every response is delivered the same
// way.
async function _fetch(api, url, { key, ...options } = {}) {
  let type, result;
  try {
    ({ type, result } = request(api, url, { key, ...options }));
  } catch (error) {
    await api.hold(key);
    throw error;
  }
  if (result && typeof result[Symbol.asyncIterator] === 'function') {
    // a fetch is a single exchange: it takes one poll and leaves, so that the
    // next advance of its key goes to the next request
    const polls = result;
    try {
      result = (await polls.next()).value;
    } finally {
      await polls.return();
    }
  }
  return new Response(JSON.stringify(responseFunction(type)(await result)), {
    status: 200,
  });
}

// Makes the API call the request maps to, synchronously, so that it takes
// effect in the order requests are made.
function request(api, url, { method = 'GET', headers, body, seed, key } = {}) {
  api.authorize(getHeader(headers, 'authorization'));
  method = method.toUpperCase();
  if (typeof body === 'string') {
    body = JSON.parse(body);
  }
  url = new URL(url);
  const segments = url.pathname.substring(1).split('/');
  if (segments[0] === 'v1') {
    segments.splice(0, 1);
  }
  const group = segments[0];
  let apiNode = api[group];
  let name = segments[1];
  let args = [body];
  let type = 'query';

  if (group === 'interactions' && segments.length === 1) {
    name = 'upload';
    type = 'data';
  } else if (group === 'ask' && segments.length === 4 && segments[1] === 'questions' && segments[3] === 'answer') {
    name = 'answer';
    args = [segments[2]];
  } else if (group === 'ask' && segments[1] === 'user_history') {
    // The resource-style API is not released yet, so it keeps its own subtree
    // under /threads and /notifications; everything else is the current API.
    const resolve = segments[2] === 'threads' || segments[2] === 'notifications' ?
      resolveUserHistory : resolveUserHistoryV0;
    ({ apiNode, name, args } = resolve(api, method, segments, body));
  }

  if (!apiNode || typeof apiNode[name] !== 'function') {
    throw new Error(`Unknown path: ${method} ${url.pathname}`);
  }

  return { type, result: apiNode[name](...args, { seed, key }) };
}

// headers as a Headers instance or a plain object, whose keys may be in any case
function getHeader(headers, name) {
  if (!headers) {
    return undefined;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name) || undefined;
  }
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key !== undefined ? headers[key] : undefined;
}

// Resolves /ask/user_history/... paths to a userHistoryV0 method, following the
// user history API in production today.
// @see https://miso-docs.apidocumentation.com/api/genai/user-history
function resolveUserHistoryV0(api, method, segments, body) {
  const apiNode = api.ask.userHistoryV0;
  const args = [body];
  const [, , sub, ...rest] = segments;
  switch (sub) {
    case 'list':
      return { apiNode, name: 'threads', args };
    case 'delete':
      return { apiNode, name: 'deleteThreads', args };
    case 'delete_all':
      return { apiNode, name: 'deleteAllThreads', args };
    case 'thread':
      break;
    default:
      return { apiNode, name: undefined, args };
  }
  switch (rest[0]) {
    case undefined:
      return { apiNode, name: 'openThread', args };
    case 'rename':
      return { apiNode, name: 'renameThread', args };
    case 'favorite':
      return { apiNode, name: 'favorite', args };
    case 'updates':
      break;
    default:
      return { apiNode, name: undefined, args };
  }
  switch (rest[1]) {
    case undefined:
      return { apiNode, name: 'updates', args };
    case 'subscribe':
      return { apiNode, name: 'subscribe', args };
    case 'unsubscribe':
      return { apiNode, name: 'unsubscribe', args };
    case 'dismiss_thread':
      return { apiNode, name: 'dismissThread', args };
    case 'dismiss_overall':
      return { apiNode, name: 'dismissOverall', args };
    case 'touch':
      return { apiNode, name: 'touchThread', args };
    default:
      return { apiNode, name: undefined, args };
  }
}

// Resolves /ask/user_history/... paths to a userHistory method, following the
// resource-style API that is not released yet.
function resolveUserHistory(api, method, segments, body) {
  const apiNode = api.ask.userHistory;
  if (segments[2] === 'notifications') {
    return segments[3] === 'dismiss' ?
      { apiNode, name: 'dismissNotification', args: [] } :
      { apiNode, name: 'getUpdates', args: [] };
  }
  if (segments[2] !== 'threads') {
    return { apiNode, name: undefined, args: [] };
  }
  const sub = segments[3];
  switch (sub) {
    case undefined:
      return { apiNode, name: 'threads', args: [] };
    case '_delete':
      return { apiNode, name: 'deleteThreads', args: [body] };
    case '_delete_all':
      return { apiNode, name: 'deleteAllThreads', args: [] };
  }
  if (segments[4] === 'read') {
    return { apiNode, name: 'markThreadAsRead', args: [sub] };
  }
  switch (method) {
    case 'GET':
      return { apiNode, name: 'getThread', args: [sub] };
    case 'PUT':
      return { apiNode, name: 'updateThread', args: [sub, body] };
    case 'DELETE':
      return { apiNode, name: 'deleteThread', args: [sub] };
    default:
      return { apiNode, name: undefined, args: [] };
  }
}
