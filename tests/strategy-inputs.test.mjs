import test from 'node:test';
import assert from 'node:assert/strict';
import inputs from '../js/strategy-inputs.js';

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';
const videos = [
  { videoId: A, title: '20일선 눌림목 전략 — 실전' },
  { videoId: B, title: 'RSI 과매도 매매법' },
  { videoId: C, title: '거래량 돌파 단타' },
];

function match(raw, list = videos) {
  const blocks = inputs.splitMemoBlocks(raw, list);
  return { blocks, ...inputs.matchMemoBlocks(blocks, list) };
}

test('parses newline, comma and whitespace URLs, all YouTube forms and deduplicates by ID', () => {
  const parsed = inputs.parseVideoInputs(`https://youtu.be/${A}?si=abc, https://www.youtube.com/watch?v=${B}&t=20\nhttps://m.youtube.com/shorts/${C}; https://youtube.com/live/${A}?feature=share https://www.youtube-nocookie.com/embed/${B}`);
  assert.deepEqual(parsed.videos.map((v) => v.videoId), [A, B, C]);
  assert.equal(parsed.videos[0].inputUrl, `https://youtu.be/${A}?si=abc`);
  assert.equal(parsed.duplicates.length, 2);
  assert.deepEqual(parsed.invalid, []);
  assert.equal(inputs.parseYouTubeId(`https://music.youtube.com/watch?v=${A}`), A);
  assert.equal(inputs.parseYouTubeId(`youtu.be/${A}`), A);
  assert.equal(inputs.parseYouTubeId(A), A);
  assert.equal(inputs.parseYouTubeId('https://youtube.com.evil.test/watch?v=' + A), null);
});

test('invalid URLs are isolated rather than blocking valid URLs', () => {
  const parsed = inputs.parseVideoInputs(`not-a-url invalid-url https://example.com/watch?v=${A} https://youtu.be/${B}`);
  assert.deepEqual(parsed.videos.map((v) => v.videoId), [B]);
  assert.equal(parsed.invalid.length, 3);
});

test('splits titled and numbered notes and matches each to its own video', () => {
  const result = match(`[20일선 눌림목 전략]\n진입 A\n\n[RSI 과매도 매매법]\n진입 B\n\n[거래량 돌파 단타]\n진입 C`);
  assert.equal(result.blocks.length, 3);
  assert.match(inputs.memoText(result.byVideo[A]), /진입 A/);
  assert.doesNotMatch(inputs.memoText(result.byVideo[A]), /진입 B|진입 C/);
  assert.match(inputs.memoText(result.byVideo[B]), /진입 B/);
  assert.match(inputs.memoText(result.byVideo[C]), /진입 C/);
  assert.equal(result.unmatched.length, 0);
  const numbered = match('1. 20일선 눌림목 전략\n진입 A\n2. RSI 과매도 매매법\n진입 B');
  assert.equal(numbered.blocks.length, 2);
  assert.match(inputs.memoText(numbered.byVideo[A]), /진입 A/);
  assert.match(inputs.memoText(numbered.byVideo[B]), /진입 B/);
});

test('explicit URLs outrank titles and unrelated URLs are not applied', () => {
  const result = match(`제목: RSI 과매도 매매법\nhttps://youtu.be/${A}\nA 설명\n\nhttps://youtu.be/ZZZZZZZZZZZ\n미입력 설명`);
  assert.match(inputs.memoText(result.byVideo[A]), /A 설명/);
  assert.equal(result.byVideo[B].length, 0);
  assert.equal(result.unmatched.length, 1);
  assert.equal(result.unmatched[0].reason, 'url_not_in_input');
});

test('unique title keywords match, while ambiguous or generic notes stay unmatched', () => {
  const unique = match('[RSI]\nRSI가 30 이하일 때 매수');
  assert.equal(unique.byVideo[B].length, 1);
  assert.equal(unique.byVideo[A].length, 0);
  const duplicate = match('[눌림목 전략]\n공통 설명', [{ videoId: A, title: '20일선 눌림목 전략' }, { videoId: B, title: '60일선 눌림목 전략' }]);
  assert.equal(duplicate.unmatched.length, 1);
  assert.equal(duplicate.unmatched[0].reason, 'ambiguous');
  const generic = match('모든 영상에 적용할 공통 설명입니다.');
  assert.equal(generic.unmatched.length, 1);
  assert.equal(generic.byVideo[A].length + generic.byVideo[B].length + generic.byVideo[C].length, 0);
});

test('generic single memo remains intact, including a numbered trading checklist', () => {
  const memo = '20일선 위에서 거래량이 평소 대비 1.8배 터지며 5일선을 재돌파할 때 분할 매수.\n1. 진입: 5일선 재돌파\n2. 손절: -4%';
  const result = match(memo, [videos[0]]);
  assert.equal(result.blocks.length, 1);
  assert.equal(result.byVideo[A].length, 1);
  assert.equal(result.byVideo[A][0].method, 'single');
  assert.equal(inputs.memoText(result.byVideo[A]), memo);
  const labeled = match('[메모]\n20일선 위에서 분할 매수. 손절 -4%.', [videos[0]]);
  assert.equal(labeled.byVideo[A].length, 1);
  assert.equal(labeled.byVideo[A][0].method, 'single');
});

test('manual selection overrides an ambiguous memo without leaking it elsewhere', () => {
  const blocks = inputs.splitMemoBlocks('[눌림목 전략]\n직접 지정', [{ videoId: A, title: '눌림목 전략' }, { videoId: B, title: '눌림목 전략' }]);
  const matched = inputs.matchMemoBlocks(blocks, [{ videoId: A, title: '눌림목 전략' }, { videoId: B, title: '눌림목 전략' }], { [blocks[0].id]: B });
  assert.equal(matched.byVideo[A].length, 0);
  assert.equal(matched.byVideo[B][0].method, 'manual');
  assert.equal(matched.unmatched.length, 0);
});

test('blank lines and Korean numbering split distinct descriptions when title keywords identify videos', () => {
  const list = [{ videoId: A, title: '20일선 눌림목 전략' }, { videoId: B, title: 'RSI 과매도 매매법' }];
  const blank = match('RSI 30 이하에서 반등할 때 매수한다.\n\n20일선 위에서 눌림목을 확인한다.', list);
  assert.equal(blank.blocks.length, 2);
  assert.match(inputs.memoText(blank.byVideo[B]), /RSI 30/);
  assert.match(inputs.memoText(blank.byVideo[A]), /20일선 위/);
  const numbered = match('1번: RSI 30 이하에서 반등할 때 매수한다.\n2번: 20일선 위에서 눌림목을 확인한다.', list);
  assert.equal(numbered.blocks.length, 2);
  assert.match(inputs.memoText(numbered.byVideo[B]), /RSI 30/);
  assert.match(inputs.memoText(numbered.byVideo[A]), /20일선 위/);
});

test('known titles split otherwise arbitrary headings and matching does not guess when titles are missing', () => {
  const list = [{ videoId: A, title: '나만의 비밀 공식' }, { videoId: B, title: '하락장 생존법' }];
  const result = match('나만의 비밀 공식\n첫 설명\n\n하락장 생존법\n둘째 설명', list);
  assert.equal(result.blocks.length, 2);
  assert.match(inputs.memoText(result.byVideo[A]), /첫 설명/);
  assert.match(inputs.memoText(result.byVideo[B]), /둘째 설명/);
  const embedded = match('이 영상은 20일선 눌림목 전략입니다.\n진입 설명', videos);
  assert.match(inputs.memoText(embedded.byVideo[A]), /진입 설명/);
  const missing = match('[RSI]\n설명', [{ videoId: A, title: 'RSI 전략' }, { videoId: B, title: '' }]);
  assert.equal(missing.unmatched.length, 1);
  assert.equal(missing.unmatched[0].reason, 'missing_title');
});
