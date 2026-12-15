import { test } from 'uvu';
import * as assert from 'uvu/assert';
import { api } from '../lib/index.js';

const SEED = 42;
const PAYLOAD = { q: 'What is Miso?' };

function makeApi() {
  return api({ deferred: true });
}

// long enough for any settled promise to have notified its handlers
function tick() {
  return new Promise(resolve => setTimeout(resolve));
}

function track(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

test('a keyed call returns a plain promise held until its key is advanced', async () => {
  const deferredApi = makeApi();
  const question = deferredApi.ask.questions(PAYLOAD, { seed: SEED, key: 'q' });
  assert.instance(question, Promise);
  assert.equal(Object.getOwnPropertyNames(question), []);
  const state = track(question);

  await tick();
  assert.is(state.settled, false);
  assert.is(deferredApi.exhausted('q'), false);

  assert.is(deferredApi.advance('q'), true);
  assert.is(deferredApi.exhausted('q'), true);
  assert.equal(await question, api().ask.questions(PAYLOAD, { seed: SEED }));

  // nothing left to deliver
  assert.is(deferredApi.advance('q'), false);
});

test('a call without a key is not held', async () => {
  const deferredApi = makeApi();
  const question = deferredApi.ask.questions(PAYLOAD, { seed: SEED });
  assert.instance(question, Promise);
  const { question_id } = await question;

  const stages = [];
  for await (const { answer_stage } of deferredApi.ask.answer(question_id)) {
    stages.push(answer_stage);
  }
  assert.equal(stages.slice(0, 3), ['fetch', 'verify', 'generate']);
  assert.is(stages[stages.length - 1], 'result');
});

test('responses arrive in the order their keys are advanced', async () => {
  const deferredApi = makeApi();
  const a = deferredApi.ask.questions({ q: 'a' }, { seed: 1, key: 'a' });
  const b = deferredApi.ask.questions({ q: 'b' }, { seed: 2, key: 'b' });
  const arrived = [];
  a.then(() => arrived.push('a'));
  b.then(() => arrived.push('b'));

  deferredApi.advance('b');
  await tick();
  assert.equal(arrived, ['b']);
  deferredApi.advance('a');
  await tick();
  assert.equal(arrived, ['b', 'a']);
});

test('calls sharing a key are served in the order they were made', async () => {
  const deferredApi = makeApi();
  const a = deferredApi.ask.questions({ q: 'a' }, { seed: 1, key: 'q' });
  const b = deferredApi.ask.questions({ q: 'b' }, { seed: 2, key: 'q' });
  const stateB = track(b);

  assert.is(deferredApi.advance('q'), true);
  await a;
  await tick();
  assert.is(stateB.settled, false);
  assert.is(deferredApi.exhausted('q'), false);

  assert.is(deferredApi.advance('q'), true);
  await b;
  assert.is(deferredApi.exhausted('q'), true);
  assert.is(deferredApi.advance('q'), false);
});

test('a request takes effect when made, not when its response is delivered', async () => {
  const deferredApi = makeApi();
  const a = deferredApi.ask.questions({ q: 'a' }, { seed: 1, key: 'a' });
  const b = deferredApi.ask.questions({ q: 'b' }, { seed: 2, key: 'b' });
  const history = deferredApi.ask.userHistory.threads({ key: 'history' });
  for (const key of ['history', 'b', 'a']) {
    deferredApi.advance(key);
  }
  const { threads } = await history;
  assert.equal(
    threads.map(({ thread_id }) => thread_id),
    [(await a).question_id, (await b).question_id],
  );
});

test('a keyed answer() gets one poll per advance', async () => {
  const deferredApi = makeApi();
  const { question_id } = await deferredApi.ask.questions(PAYLOAD, { seed: SEED });
  const answer = deferredApi.ask.answer(question_id, { key: 'answer' });
  assert.type(answer[Symbol.asyncIterator], 'function');

  const first = answer.next();
  const state = track(first);
  await tick();
  assert.is(state.settled, false);

  deferredApi.advance('answer');
  assert.equal((await first).value.answer_stage, 'fetch');
  assert.is((await first).done, false);

  // polls released ahead of their next() are kept in order
  deferredApi.advance('answer');
  deferredApi.advance('answer');
  assert.is((await answer.next()).value.answer_stage, 'verify');
  assert.is((await answer.next()).value.answer_stage, 'generate');
  assert.is(deferredApi.exhausted('answer'), false);
});

test('an answer is exhausted once its finished poll is released', async () => {
  const deferredApi = makeApi();
  const { question_id } = await deferredApi.ask.questions(PAYLOAD, { seed: SEED });
  const answer = deferredApi.ask.answer(question_id, { key: 'answer' });
  const consumed = (async () => {
    const responses = [];
    for await (const response of answer) {
      responses.push(response);
    }
    return responses;
  })();

  let advances = 0;
  while (!deferredApi.exhausted('answer')) {
    assert.is(deferredApi.advance('answer'), true);
    advances++;
  }
  assert.is(deferredApi.advance('answer'), false);

  const responses = await consumed;
  assert.is(responses.length, advances);
  assert.is(responses.filter(({ finished }) => finished).length, 1);
  assert.is(responses[responses.length - 1].finished, true);
});

test('a failed request rejects once advanced', async () => {
  const deferredApi = makeApi();

  const thread = deferredApi.ask.userHistory.getThread('unknown', { key: 'thread' });
  const state = track(thread);
  await tick();
  assert.is(state.settled, false);
  deferredApi.advance('thread');
  try {
    await thread;
    assert.unreachable();
  } catch (error) {
    assert.is(error.status, 404);
  }

  const answer = deferredApi.ask.answer('unknown', { key: 'answer' });
  deferredApi.advance('answer');
  assert.is(deferredApi.exhausted('answer'), true);
  try {
    await answer.next();
    assert.unreachable();
  } catch (error) {
    assert.is(error.status, 404);
  }
  assert.is((await answer.next()).done, true);
});

test('other groups and me() are deferred too', async () => {
  const deferredApi = makeApi();
  const plainApi = api();
  const cases = [
    [deferredApi.search.search({ rows: 2 }, { seed: SEED, key: 'k' }), plainApi.search.search({ rows: 2 }, { seed: SEED })],
    [deferredApi.ask.userHistoryV0.threads({}, { key: 'k' }), plainApi.ask.userHistoryV0.threads()],
    [deferredApi.me({ seed: SEED, timestamp: 0, key: 'k' }), plainApi.me({ seed: SEED, timestamp: 0 })],
  ];
  for (const [response, expected] of cases) {
    assert.is(deferredApi.exhausted('k'), false);
    deferredApi.advance('k');
    assert.equal(await response, expected);
  }
  assert.is(deferredApi.exhausted('k'), true);
});

test('hold() is released like a response', async () => {
  const deferredApi = makeApi();
  const state = track(deferredApi.hold('k'));
  await tick();
  assert.is(state.settled, false);
  deferredApi.advance('k');
  await tick();
  assert.is(state.settled, true);

  // nothing to hold without a key, or out of deferred mode
  await deferredApi.hold();
  await api().hold('k');
});

// Holds `count` requests keyed by their position, then advances them all at
// random, returning the keys in delivery order
function deliverAtRandom(seed, count = 200) {
  const deferredApi = api({ deferred: true, seed });
  for (let i = 0; i < count; i++) {
    deferredApi.ask.questions({ q: `${i}` }, { seed: i, key: i });
  }
  const keys = [];
  for (let key; (key = deferredApi.advanceAny()) !== undefined;) {
    keys.push(key);
  }
  assert.is(deferredApi.advanceAny(), undefined);
  return keys;
}

test('advanceAny() delivers every held response once, reproducibly by seed', () => {
  const keys = deliverAtRandom(SEED);
  assert.equal([...keys].sort((a, b) => a - b), [...Array(200).keys()]);
  assert.equal(deliverAtRandom(SEED), keys);
  assert.not.equal(deliverAtRandom(SEED + 1), keys);
});

test('advanceAny() delivers mostly in order, with occasional slow responses', () => {
  const keys = deliverAtRandom(SEED);
  // a response is late when one requested after it was delivered before it
  let latest = -1;
  let late = 0;
  let maxDelay = 0;
  keys.forEach((key, position) => {
    if (key < latest) {
      late++;
      maxDelay = Math.max(maxDelay, position - key);
    }
    latest = Math.max(latest, key);
  });
  assert.ok(late > 0, 'some responses are late');
  assert.ok(late < keys.length * 0.4, `most responses are in order (${late} late)`);
  assert.ok(maxDelay <= 5, `late responses are only a few requests behind (${maxDelay})`);
});

test('advanceAny() resolves the response of the key it returns', async () => {
  const deferredApi = api({ deferred: true, seed: SEED });
  const responses = new Map();
  const arrived = [];
  for (const key of ['a', 'b', 'c']) {
    responses.set(key, deferredApi.ask.questions({ q: key }, { seed: 1, key }));
    responses.get(key).then(() => arrived.push(key));
  }
  const keys = [];
  for (let key; (key = deferredApi.advanceAny()) !== undefined;) {
    keys.push(key);
    await responses.get(key);
    assert.is(deferredApi.exhausted(key), true);
  }
  assert.equal(arrived, keys);
  assert.equal([...keys].sort(), ['a', 'b', 'c']);
});

test('advanceAny() releases the polls of an answer one at a time', async () => {
  const deferredApi = api({ deferred: true, seed: SEED });
  const { question_id } = await deferredApi.ask.questions(PAYLOAD, { seed: SEED });
  const answer = deferredApi.ask.answer(question_id, { key: 'answer' });

  assert.is(deferredApi.advanceAny(), 'answer');
  assert.is((await answer.next()).value.answer_stage, 'fetch');
  assert.is(deferredApi.exhausted('answer'), false);

  let polls = 1;
  while (deferredApi.advanceAny() === 'answer') {
    polls++;
  }
  assert.is(deferredApi.exhausted('answer'), true);
  let consumed = 1;
  for await (const _ of answer) {
    consumed++;
  }
  assert.is(consumed, polls);
});

test('an api is not deferred unless asked', () => {
  const plainApi = api();
  assert.is(plainApi.deferred, false);
  assert.type(plainApi.ask.questions(PAYLOAD, { seed: SEED, key: 'q' }).question_id, 'string');
  assert.is(plainApi.advance('q'), false);
  assert.is(plainApi.exhausted('q'), true);
});

test.run();
