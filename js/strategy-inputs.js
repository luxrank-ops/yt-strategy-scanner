/* Shared, dependency-free input rules for the PWA and the extraction Worker. */
(function (root, factory) {
  var api = factory();
  root.YTStrategyInputs = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  var URL_RE = /(?:https?:\/\/|(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\/)[^\s<>"'\[\]{}()，,;；]+/gi;
  var GENERIC_WORDS = new Set(['매매법', '전략', '매매', '주식', '투자', '영상', '유튜브', 'youtube', '기초', '실전', '완벽', '정리', '방법', '공략', '기법', '시그널', '분석', '설명', '사용법', '기준', '조건', '공개', '해설', '강의', '완전', '초보', '시리즈', 'part']);
  var STRONG_TERMS = ['RSI', 'MACD', 'VWAP', 'FVG', 'OBV', 'ADX', 'EMA', 'SMA', 'ATR', 'CCI', 'DMI', '200일선', '120일선', '60일선', '20일선', '10일선', '5일선', '3일선', '이동평균', '이평선', '볼린저', '스토캐스틱', '이격도', '골든크로스', '데드크로스', '정배열', '역배열', '눌림목', '돌파', '역추세', '추세추종', '추세', '스윙', '단타', '장기투자', '갭상승', '갭하락', '거래량', '과매도', '과매수', '공매도', '손절', '익절', '캔들', '지지', '저항', '상한가', '하한가', '박스권', '상승장', '하락장', '반등', '회귀', '분할매수', '분할매도', '보합', '모멘텀', '리스크'];

  function cleanToken(raw) {
    var value = String(raw || '').trim().replace(/^[<\[({"'“”‘’]+/, '').replace(/[>\])}"'“”‘’.,!?]+$/, '');
    if (/^(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(value)) value = 'https://' + value;
    return value;
  }

  function parseYouTubeId(rawUrl) {
    var value = cleanToken(rawUrl);
    if (!value) return null;
    if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
    try {
      var url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      var host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
      var id = '';
      if (host === 'youtu.be') {
        id = url.pathname.split('/').filter(Boolean)[0] || '';
      } else if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
        var parts = url.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].indexOf(parts[0].toLowerCase()) >= 0) id = parts[1];
        else if (!parts.length || parts[0].toLowerCase() === 'watch') id = url.searchParams.get('v') || '';
      }
      return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    } catch (e) { return null; }
  }

  function canonicalVideoUrl(id) { return 'https://www.youtube.com/watch?v=' + id; }

  function parseVideoInputs(input) {
    var values = Array.isArray(input) ? input : [input];
    var videos = [], invalid = [], duplicates = [];
    var seen = new Set();
    var tokens = [];
    values.forEach(function (value) { tokens = tokens.concat(String(value || '').split(/[\s,;，；]+/).filter(Boolean)); });
    tokens.forEach(function (token) {
        var original = cleanToken(token);
        if (!original) return;
        var bare = /^[A-Za-z0-9_-]{11}$/.test(original);
        if (bare && /^[a-z-]+$/.test(original) && original.indexOf('-') >= 0) { invalid.push({ input: original, message: '유효한 유튜브 영상 URL이 아닙니다.' }); return; }
        var id = parseYouTubeId(original);
        if (!id) { invalid.push({ input: original, message: '유효한 유튜브 영상 URL이 아닙니다.' }); return; }
        if (seen.has(id)) { duplicates.push({ videoId: id, input: original }); return; }
        seen.add(id);
        videos.push({ videoId: id, url: canonicalVideoUrl(id), inputUrl: /^[A-Za-z0-9_-]{11}$/.test(original) ? canonicalVideoUrl(id) : original });
    });
    return { videos: videos, invalid: invalid, duplicates: duplicates };
  }

  function normalizeTitle(raw) {
    return String(raw || '').normalize('NFKC').toLowerCase().replace(URL_RE, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  function compact(raw) { return normalizeTitle(raw).replace(/\s/g, ''); }

  function terms(raw) {
    var normalized = normalizeTitle(raw);
    var found = new Set();
    normalized.split(' ').filter(function (token) { return token && token.length >= 2 && !GENERIC_WORDS.has(token); }).forEach(function (token) { found.add(token); });
    var collapsed = normalized.replace(/\s/g, '');
    STRONG_TERMS.forEach(function (term) {
      var lower = term.toLowerCase();
      if (collapsed.indexOf(lower) >= 0) found.add(lower);
    });
    return Array.from(found);
  }

  function meaningful(raw) { return terms(raw).filter(function (term) { return !GENERIC_WORDS.has(term); }); }
  function meaningfulKey(raw) {
    var value = normalizeTitle(raw);
    GENERIC_WORDS.forEach(function (word) { value = value.split(word).join(' '); });
    return value.replace(/\s/g, '');
  }

  function looksLikeTitle(raw) {
    var value = String(raw || '').trim();
    if (!value || value.length > 95 || /[：:=%]/.test(value) || /[.!?。！？]$/.test(value)) return false;
    if (/^(?:매수|매도|진입|청산|손절|익절|분할|비중|리스크|조건|주의|참고|예시|목표|타임프레임|시간대|종목)(?:|\s|[:：=])/i.test(value)) return false;
    if (/(?:전략|매매법|기법|공략|방법|시그널|패턴|타이밍|법칙|공식)$/.test(value)) return true;
    if (/(?:위에서|아래에서|돌파할|터지|확인|매수|매도|손절|익절|분할|이탈|이상|이하|경우|때|하면|한다|합니다|입니다|됩니다)/.test(value)) return false;
    if (/(?:매매법|전략)/.test(value) && value.length <= 65) return true;
    return STRONG_TERMS.some(function (term) { return value.toLowerCase().indexOf(term.toLowerCase()) >= 0; });
  }

  function stripNumber(raw) {
    var match = String(raw || '').trim().match(/^(?:(?:\d{1,3}\s*(?:[.)]|번\s*[:：.)-]?)|\(\d{1,3}\)|[①-⑳]|(?:첫\s*번?째|두\s*번?째|세\s*번?째|네\s*번?째|다섯\s*번?째)\s*[:：.)-]?)\s*)(.+)$/);
    return match ? match[1].trim() : '';
  }

  function titleFromLine(line, videos) {
    var value = String(line || '').trim();
    if (!value) return null;
    var match = value.match(/^#{1,6}\s+(.+)$/);
    if (match) return { title: cleanTitle(match[1]), explicit: true };
    match = value.match(/^(?:(?:영상\s*)?제목|video\s*title|title)\s*[:：]\s*(.+)$/i);
    if (match) return { title: cleanTitle(match[1]), explicit: true };
    match = value.match(/^(?:(?:유튜브\s*)?영상|youtube)\s*[:：]\s*(.+)$/i);
    if (match && cleanTitle(match[1])) return { title: cleanTitle(match[1]), explicit: true };
    match = value.match(/^(?:매매법|전략)(?:\s*제목)?\s*[:：]\s*(.+)$/i);
    if (match) {
      var labelText = cleanTitle(match[1]);
      if (looksLikeTitle(labelText) || (labelText.length <= 80 && !/[.%!?]/.test(labelText) && !/(?:위에서|아래에서|이상|이하|매수|매도|손절|익절)/.test(labelText)) || (videos && videos.some(function (video) { return video.title && compact(video.title) === compact(labelText); }))) return { title: labelText, explicit: true };
      return null;
    }
    match = value.match(/^\s*(?:\[(?:영상\s*)?제목\]|【(?:영상\s*)?제목】)\s*(.+)$/i);
    if (match) return { title: cleanTitle(match[1]), explicit: true };
    match = value.match(/^(?:【(.+?)】|\[(.+?)\]|〈(.+?)〉)\s*$/);
    if (match && !/^(?:https?:|www\.)/i.test(match[1] || match[2] || match[3])) {
      var bracket = cleanTitle(match[1] || match[2] || match[3]);
      if (/^(?:메모|수동\s*자막|자막|설명|매매\s*조건|사용자\s*메모|매매법|전략)$/i.test(bracket)) return null;
      return { title: bracket, explicit: true };
    }
    match = value.match(/^(?:메모|매매법|전략|영상)\s*(?:#?\d{1,3}|[①-⑳])\s*[:：.)-]?\s*(.+)$/i);
    if (match) return { title: cleanTitle(match[1]), explicit: true };
    var numbered = stripNumber(value);
    if (numbered) {
      if (looksLikeTitle(numbered) || /https?:\/\//i.test(numbered)) return { title: cleanTitle(numbered), explicit: false, numbered: true };
      var split = numbered.match(/^(.{2,80}?)\s*[:：]\s+(.+)$/);
      if (split && looksLikeTitle(split[1])) return { title: cleanTitle(split[1]), explicit: false, numbered: true };
      return null;
    }
    if (videos && videos.length) {
      var key = compact(value);
      if (key && videos.some(function (video) { return video.title && compact(video.title) === key; })) return { title: cleanTitle(value), explicit: false };
      if (key && value.length <= 140) {
        var embedded = videos.filter(function (video) { var title = compact(video.title), meaningful = meaningfulKey(video.title); return (title.length >= 4 && key.indexOf(title) >= 0) || (meaningful.length >= 4 && key.indexOf(meaningful) >= 0); });
        if (embedded.length === 1) return { title: embedded[0].title, explicit: false };
      }
    }
    if (URL_RE.test(value)) {
      URL_RE.lastIndex = 0;
      var withoutUrl = cleanTitle(value);
      if (withoutUrl && looksLikeTitle(withoutUrl)) return { title: withoutUrl, explicit: false };
    }
    URL_RE.lastIndex = 0;
    if (looksLikeTitle(value)) return { title: cleanTitle(value), explicit: false };
    var inline = value.match(/^(.{2,80}?)\s*[:：]\s+(.+)$/);
    if (inline && looksLikeTitle(inline[1])) return { title: cleanTitle(inline[1]), explicit: false };
    return null;
  }

  function cleanTitle(raw) {
    return String(raw || '').replace(URL_RE, '').replace(/\s*[-–—|]\s*$/, '').replace(/^\s*(?:영상\s*)?제목\s*[:：]\s*/i, '').trim().slice(0, 200);
  }

  function urlsInText(text) {
    var found = [];
    String(text || '').replace(URL_RE, function (match) {
      var id = parseYouTubeId(match);
      if (id && found.indexOf(id) < 0) found.push(id);
      return match;
    });
    return found;
  }

  function standaloneUrl(line) {
    var value = String(line || '').trim().replace(/^(?:(?:유튜브|영상)?\s*(?:URL|링크|주소)|YouTube)\s*[:：]\s*/i, '');
    var match = value.match(URL_RE);
    return Boolean(match && match.length === 1 && !value.replace(URL_RE, '').replace(/[\s<>()\[\]"'：:.-]/g, ''));
  }

  function genericHeading(line) { return /^(?:\[(?:메모|수동\s*자막|자막|설명|매매\s*조건|사용자\s*메모|매매법|전략)\]|【(?:메모|수동\s*자막|자막|설명|매매\s*조건|사용자\s*메모|매매법|전략)】)$/i.test(String(line || '').trim()); }

  function strategyHint(line, videos) {
    if (!Array.isArray(videos) || videos.length < 2) return '';
    var value = stripNumber(line) || String(line || '').trim();
    if (!value || /^(?:진입|매수|매도|청산|손절|익절|분할|비중|리스크|조건|주의|참고|예시|목표|타임프레임|시간대|종목)(?:\s|[:：=])/i.test(value)) return '';
    var noteTerms = terms(value).filter(function (term) { return STRONG_TERMS.some(function (strong) { return strong.toLowerCase() === term; }) && ['손절', '익절', '거래량', '지지', '저항', '캔들', '리스크', '추세'].indexOf(term) < 0; });
    var candidates = videos.filter(function (video) { return video.title && noteTerms.some(function (term) { return terms(video.title).indexOf(term) >= 0; }); });
    return candidates.length === 1 ? candidates[0].videoId : '';
  }

  function buildBlock(lines, index, videos) {
    var text = lines.join('\n').trim();
    if (!text) return null;
    var title = '', explicit = false, titleLine = -1;
    var meaningfulLines = lines.map(function (line, i) { return { line: line, index: i }; }).filter(function (entry) { return entry.line.trim(); });
    for (var i = 0; i < Math.min(meaningfulLines.length, 3); i++) {
      var entry = meaningfulLines[i];
      if (standaloneUrl(entry.line)) continue;
      var header = titleFromLine(entry.line, videos || []);
      if (header && header.title) { title = header.title; explicit = header.explicit; titleLine = entry.index; break; }
    }
    var refs = urlsInText(text);
    var body = titleLine >= 0 ? lines.filter(function (line, i) { return i !== titleLine && !standaloneUrl(line); }).join('\n').trim() : lines.filter(function (line) { return !standaloneUrl(line); }).join('\n').trim();
    return { id: 'memo-' + index, title: title, text: text, body: body || text, explicit: explicit, videoId: refs.length === 1 ? refs[0] : null, videoIds: refs };
  }

  function splitMemoBlocks(raw, videos) {
    var text = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return [];
    var knownVideos = Array.isArray(videos) ? videos : [];
    var lines = text.split('\n');
    var chunks = [], current = [];
    var numberedHeaders = lines.filter(function (line) { var h = titleFromLine(line, knownVideos); return h && h.numbered; }).length;
    var lastNonempty = -1;
    var hasBody = function () { return current.some(function (line) { return line.trim() && !standaloneUrl(line) && !titleFromLine(line, knownVideos); }); };
    var flush = function () { if (current.some(function (line) { return line.trim(); })) chunks.push(current); current = []; };
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i], trimmed = line.trim();
      if (/^(?:-{3,}|={3,}|\*{3,}|_{3,})$/.test(trimmed)) { flush(); lastNonempty = i; continue; }
      if (!trimmed) { current.push(line); continue; }
      var header = titleFromLine(line, knownVideos);
      var isUrl = standaloneUrl(line);
      var generic = genericHeading(line);
      var previousBlank = lastNonempty < 0 || i - lastNonempty > 1;
      var previousTitle = lastNonempty >= 0 && Boolean(titleFromLine(lines[lastNonempty], knownVideos));
      var previousUrl = lastNonempty >= 0 && standaloneUrl(lines[lastNonempty]);
      var next = lines.slice(i + 1).find(function (entry) { return entry.trim(); }) || '';
      var hint = strategyHint(line, knownVideos);
      var currentHint = current.map(function (entry) { return strategyHint(entry, knownVideos); }).find(Boolean) || '';
      var boundary = false;
      if (header && header.explicit) boundary = current.some(function (entry) { return entry.trim(); }) && !previousUrl;
      else if (header && header.numbered && numberedHeaders > 1) boundary = current.some(function (entry) { return entry.trim(); }) && !previousUrl;
      else if (header && (previousBlank || previousUrl) && hasBody()) boundary = true;
      else if (generic && hasBody()) boundary = true;
      else if (hint && currentHint && hint !== currentHint && hasBody() && (previousBlank || stripNumber(line))) boundary = true;
      else if (isUrl && hasBody()) boundary = true;
      else if (isUrl && current.some(function (entry) { return entry.trim(); }) && !previousTitle && !previousUrl && !titleFromLine(next, knownVideos)) boundary = true;
      if (boundary) flush();
      current.push(line);
      lastNonempty = i;
    }
    flush();
    var result = [];
    chunks.forEach(function (chunk) { var block = buildBlock(chunk, result.length + 1, knownVideos); if (block) result.push(block); });
    return result;
  }

  function titleScore(noteTitle, videoTitle) {
    var note = compact(noteTitle), video = compact(videoTitle);
    if (!note || !video) return 0;
    if (note === video) return 100;
    var noteTerms = meaningful(noteTitle), videoTerms = meaningful(videoTitle);
    var noteKey = meaningfulKey(noteTitle), videoKey = meaningfulKey(videoTitle);
    if (noteKey && videoKey && noteKey === videoKey) return 95;
    if (noteKey && videoKey && (noteKey.length >= 2 && videoKey.length >= 2) && (noteKey.indexOf(videoKey) >= 0 || videoKey.indexOf(noteKey) >= 0)) return 85;
    var overlap = noteTerms.filter(function (term) { return videoTerms.indexOf(term) >= 0; });
    if (overlap.length >= 2) return 70 + Math.min(10, overlap.length * 3);
    if (overlap.length === 1) {
      var strong = STRONG_TERMS.some(function (term) { return term.toLowerCase() === overlap[0]; });
      if ((strong || overlap[0].length >= 3) && (noteTerms.length === 1 || videoTerms.length === 1)) return 55;
    }
    return 0;
  }

  function matchMemoBlocks(blocks, videos, overrides) {
    var notes = Array.isArray(blocks) ? blocks : [];
    var list = Array.isArray(videos) ? videos : [];
    var byVideo = {}, unmatched = [];
    var choices = overrides && typeof overrides === 'object' ? overrides : {};
    list.forEach(function (video) { byVideo[video.videoId] = []; });
    notes.forEach(function (block) {
      var chosen = choices[block.id];
      if (chosen && byVideo[chosen]) { byVideo[chosen].push(Object.assign({}, block, { method: 'manual' })); return; }
      if (block.videoIds && block.videoIds.length > 1) { unmatched.push(Object.assign({}, block, { reason: 'multiple_urls' })); return; }
      if (block.videoId) {
        if (byVideo[block.videoId]) byVideo[block.videoId].push(Object.assign({}, block, { method: 'url' }));
        else unmatched.push(Object.assign({}, block, { reason: 'url_not_in_input' }));
        return;
      }
      if (block.title) {
        var scores = list.map(function (video) { return { video: video, score: titleScore(block.title, video.title) }; }).filter(function (entry) { return entry.score > 0; }).sort(function (a, b) { return b.score - a.score; });
        if (!scores.length) { unmatched.push(Object.assign({}, block, { reason: list.some(function (video) { return !video.title; }) ? 'missing_title' : 'no_match' })); return; }
        var best = scores[0], second = scores[1];
        if (second && (best.score - second.score < 10 || (best.score === 100 && second.score === 100))) { unmatched.push(Object.assign({}, block, { reason: 'ambiguous', candidates: scores.filter(function (entry) { return best.score - entry.score < 10; }).map(function (entry) { return entry.video.videoId; }) })); return; }
        if (best.score < 100 && list.some(function (video) { return !video.title && video.videoId !== best.video.videoId; })) { unmatched.push(Object.assign({}, block, { reason: 'missing_title' })); return; }
        byVideo[best.video.videoId].push(Object.assign({}, block, { method: best.score >= 85 ? 'title' : 'keyword' }));
        return;
      }
      if (notes.length === 1 && list.length === 1 && !block.explicit) { byVideo[list[0].videoId].push(Object.assign({}, block, { method: 'single' })); return; }
      var noteTerms = terms(block.text).filter(function (term) { return STRONG_TERMS.some(function (strong) { return strong.toLowerCase() === term; }); });
      var candidates = list.filter(function (video) { return video.title && noteTerms.some(function (term) { return terms(video.title).indexOf(term) >= 0; }); });
      if (candidates.length === 1 && !list.some(function (video) { return !video.title; })) { byVideo[candidates[0].videoId].push(Object.assign({}, block, { method: 'keyword' })); return; }
      unmatched.push(Object.assign({}, block, { reason: candidates.length > 1 ? 'ambiguous' : (list.some(function (video) { return !video.title; }) ? 'missing_title' : 'no_match'), candidates: candidates.map(function (video) { return video.videoId; }) }));
    });
    return { byVideo: byVideo, unmatched: unmatched };
  }

  function memoText(notes) { return (Array.isArray(notes) ? notes : []).map(function (note) { return String(note.text || '').trim(); }).filter(Boolean).join('\n\n'); }

  function publicMemos(notes) {
    return (Array.isArray(notes) ? notes : []).slice(0, 10).map(function (note) {
      return { id: String(note.id || '').slice(0, 60), title: String(note.title || '').slice(0, 200), text: String(note.text || '').slice(0, 4000), method: String(note.method || '').slice(0, 20) };
    });
  }

  return { parseYouTubeId: parseYouTubeId, canonicalVideoUrl: canonicalVideoUrl, parseVideoInputs: parseVideoInputs, splitMemoBlocks: splitMemoBlocks, matchMemoBlocks: matchMemoBlocks, memoText: memoText, publicMemos: publicMemos, normalizeTitle: normalizeTitle };
});
