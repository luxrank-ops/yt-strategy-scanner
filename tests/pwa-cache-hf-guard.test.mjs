// tests/pwa-cache-hf-guard.test.mjs — v22.13 PWA 캐시·HF 상태 표시 정적 가드(경량)
// 재발 방지: (1) sw.js CACHE_NAME 형식 + 코드 버전과의 정합(앱 셸만 올리고 CACHE_NAME 방치 금지),
//            (2) sw.js APP_SHELL 이 index.html 의 로컬 js 모듈을 모두 포함,
//            (3) js/huggingface-ui.js refreshHfConfig() 가 오류를 빈 catch 로 삼키지 않음.
// 외부 의존성 없이 파일만 읽는 정적 테스트라 node --test 로 즉시 실행된다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** "function name(...) { ... }" 본문을 중괄호 깊이로 추출한다. */
function extractFunctionBody(source, name) {
  const start = source.search(new RegExp('function\\s+' + name + '\\s*\\('));
  assert.ok(start >= 0, `function ${name} 를 찾지 못했습니다`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart >= 0, `function ${name} 본문이 열리지 않았습니다`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  assert.fail(`function ${name} 본문의 닫는 괄호를 찾지 못했습니다`);
}

const EMPTY_CATCH = /\.catch\s*\(\s*function\s*\([^)]*\)\s*\{\s*\}\s*\)/;

test('sw.js: CACHE_NAME 은 yt-strategy-scanner-v<major>.<minor> 형식이다', () => {
  const sw = read('sw.js');
  const m = sw.match(/const\s+CACHE_NAME\s*=\s*'([^']+)'\s*;/);
  assert.ok(m, 'sw.js 에 const CACHE_NAME 선언이 있어야 한다');
  assert.match(
    m[1],
    /^yt-strategy-scanner-v\d+\.\d+$/,
    `CACHE_NAME 형식이 잘못됨: ${m[1]} (예: yt-strategy-scanner-v22.13)`
  );
});

test('sw.js: CACHE_NAME 버전이 index.html·js/ 코드 버전보다 낮지 않다 (v22.12 미범프 재발 방지)', () => {
  const sw = read('sw.js');
  const m = sw.match(/const\s+CACHE_NAME\s*=\s*'yt-strategy-scanner-v(\d+)\.(\d+)'\s*;/);
  assert.ok(m, 'CACHE_NAME 버전을 읽지 못했습니다');
  const cacheVer = [Number(m[1]), Number(m[2])];

  let maxVer = [0, 0];
  let maxWhere = '';
  const files = ['index.html', ...readdirSync(join(ROOT, 'js'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join('js', f))];
  for (const rel of files) {
    const text = read(rel);
    for (const hit of text.matchAll(/[vV](\d+)\.(\d+)/g)) {
      const v = [Number(hit[1]), Number(hit[2])];
      if (v[0] > maxVer[0] || (v[0] === maxVer[0] && v[1] > maxVer[1])) {
        maxVer = v;
        maxWhere = rel;
      }
    }
  }
  assert.ok(maxVer[0] > 0, 'index.html·js/ 에서 버전 표기를 찾지 못했습니다');

  const cmp = cacheVer[0] !== maxVer[0] ? cacheVer[0] - maxVer[0] : cacheVer[1] - maxVer[1];
  assert.ok(
    cmp >= 0,
    `앱 셸(index.html·js/)은 v${maxVer[0]}.${maxVer[1]}(${maxWhere})까지 올라갔는데 ` +
    `sw.js CACHE_NAME 은 v${cacheVer[0]}.${cacheVer[1]} 입니다. 같은 PR에서 CACHE_NAME 을 범프하세요.`
  );
});

test('sw.js: APP_SHELL 은 index.html 의 로컬 js 모듈을 모두 포함한다', () => {
  const sw = read('sw.js');
  const html = read('index.html');
  const shellMatch = sw.match(/const\s+APP_SHELL\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(shellMatch, 'sw.js 에 APP_SHELL 배열이 있어야 한다');
  const shell = shellMatch[1];

  const localScripts = [...html.matchAll(/<script\s+src="\.\/(js\/[^"]+\.js)"/g)].map((x) => x[1]);
  assert.ok(localScripts.length > 0, 'index.html 에서 로컬 js <script> 를 찾지 못했습니다');
  for (const rel of localScripts) {
    assert.ok(
      shell.includes(`'./${rel}'`),
      `sw.js APP_SHELL 에 './${rel}' 이 없습니다 (오프라인 캐시 누락)`
    );
  }
});

test('js/huggingface-ui.js: refreshHfConfig() 에 빈 .catch(function () {}) 가 없다', () => {
  const body = extractFunctionBody(read('js/huggingface-ui.js'), 'refreshHfConfig');
  assert.doesNotMatch(body, EMPTY_CATCH, 'refreshHfConfig() 가 빈 catch 로 오류를 삼키고 있습니다');
  assert.match(body, /\.catch\s*\(/, 'refreshHfConfig() 에 실패 처리(.catch)가 있어야 한다');
  assert.match(body, /hfConfigSummary/, 'refreshHfConfig() 는 #hfConfigSummary 상태 문구를 갱신해야 한다');
});

test('js/huggingface-ui.js: 파일 전체에 빈 .catch(function () {}) 가 남아 있지 않다', () => {
  const src = read('js/huggingface-ui.js');
  const hit = src.match(EMPTY_CATCH);
  assert.equal(hit, null, `빈 catch(오류 삼킴) 발견: ${hit && hit[0]}`);
});
