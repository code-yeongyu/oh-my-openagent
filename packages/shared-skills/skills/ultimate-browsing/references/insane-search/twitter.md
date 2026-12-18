# X/Twitter 접근 전략

> WebFetch는 402로 차단됨. 아래 방법으로 우회한다. 모두 API 키/인증 불필요.

## 검색 (트윗 발견)

```python
<사용 가능한 web search tool>(query="site:x.com {검색어}")  # Claude Code: WebSearch / OpenCode 계열: websearch_web_search_exa 등 — 하네스마다 실제 tool 이름이 다르므로 현재 세션의 tool 목록에서 확인할 것
```

웹 검색 도구는 X 포스트를 검색 결과로 반환한다. 제목, snippet, URL을 획득할 수 있지만 트윗 전문이나 engagement 수치는 없다.

## 타임라인 조회 — Syndication API

특정 핸들의 최근 ~100개 트윗 + engagement 수치(likes, RTs) 제공.

### 엔드포인트

```
https://syndication.twitter.com/srv/timeline-profile/screen-name/{handle}
```

### 원샷 스크립트

```bash
curl -sL "https://syndication.twitter.com/srv/timeline-profile/screen-name/{handle}" | \
python3 -c "
import sys, json, re, html
content = sys.stdin.read()
match = re.search(r'__NEXT_DATA__.*?>(.*?)</script>', content)
if match:
    data = json.loads(match.group(1))
    for e in data['props']['pageProps']['timeline']['entries']:
        if e['type'] == 'tweet':
            t = e['content']['tweet']
            print(f\"@{t['user']['screen_name']} ({t.get('created_at','?')})\")
            print(f\"  {html.unescape(t.get('full_text',''))[:300]}\")
            print(f\"  Likes: {t.get('favorite_count',0)} | RTs: {t.get('retweet_count',0)}\")
            print('---')
"
```

### 가져올 수 있는 데이터

| 필드 | 경로 | 예시 |
|------|------|------|
| 트윗 전문 | `tweet.full_text` | "Give your agent the..." |
| 작성자 핸들 | `tweet.user.screen_name` | "openclaw" |
| 작성자 이름 | `tweet.user.name` | "OpenClaw" |
| 좋아요 수 | `tweet.favorite_count` | 1929 |
| RT 수 | `tweet.retweet_count` | 169 |
| 작성 시각 | `tweet.created_at` | "Mon Apr 06 04:04:08 +0000 2026" |
| 트윗 ID | `tweet.id_str` | "2041003999856406714" |
| 미디어 URL | `tweet.entities.media[].media_url_https` | 이미지/동영상 URL |

### 제한

- 최근 ~100개 반환 (페이지네이션 불가)
- 비공개 계정 접근 불가
- 검색 기능 없음 (타임라인만)
- **저팔로워/신규 계정**: `hasResults: false` 반환 가능. 이 경우 oEmbed 개별 트윗 접근은 정상 동작하므로 "조합 패턴"으로 폴백.
- 비공식 엔드포인트 — X가 변경/차단 가능

## 개별 트윗 조회 — oEmbed API

특정 트윗 URL을 알 때 전문 가져오기.

### 엔드포인트

```
https://publish.twitter.com/oembed?url=https://x.com/{user}/status/{tweet_id}
```

### 사용법

```bash
curl -sL "https://publish.twitter.com/oembed?url=https://x.com/{user}/status/{tweet_id}"
```

### 응답 (JSON)

| 필드 | 설명 |
|------|------|
| `author_name` | 작성자 표시 이름 |
| `author_url` | 작성자 프로필 URL |
| `html` | 트윗 전문이 포함된 HTML blockquote |
| `url` | 트윗 원본 URL |

## Single Post — `tweet-result` Endpoint

`cdn.syndication.twimg.com/tweet-result` returns structured JSON (text, author metadata, engagement counts) directly without HTML scraping:

```bash
python3 -c "from curl_cffi import requests as r; \
d=r.get('https://cdn.syndication.twimg.com/tweet-result?id={tweet_id}&token=a', impersonate='safari').json(); \
print(d['user']['name'], '@'+d['user']['screen_name']); print(d['text'])"
```

## Long-Form Posts & X Articles — `api.fxtwitter.com` Conditional Fallback (v0.17.0)

Both `tweet-result` and `oEmbed` silently truncate long-form posts around 280 characters and return only a `t.co` link for X Articles, with no truncation flag. Escalate to `https://api.fxtwitter.com/{handle}/status/{tweet_id}` **only** when the initial `tweet-result` JSON shows a truncation signal:

| Signal in `tweet-result` JSON | Meaning |
|---|---|
| `note_tweet` key present | Long-form post |
| `article` key present | X Article (body blocks live at `tweet.article.content.blocks[].text`) |
| `text` length `>= 270` characters | Likely truncated long-form post |
| `text` contains only a `t.co` URL | Likely an X Article or media wrapper |

- **Short posts**: do NOT call `api.fxtwitter.com` when none of the four signals is present.
- **On success**: record `route: fxtwitter` and extract the full text (or article title + content blocks).
- **On failure or non-longer response**: keep the `tweet-result` body and explicitly mark `truncated_possible: true` with `truncation_reason` (`fxtwitter_failed` or `fxtwitter_disabled`) so truncation is never silent.
- **Third-party transmission notice**: querying `api.fxtwitter.com` sends the post ID and author handle to a third-party service (`fxtwitter.com`, community-operated, no SLA). Disable this fallback via `INSANE_SEARCH_FXTWITTER=0` when third-party relay is disallowed (record `truncation_reason: fxtwitter_disabled`).

## 조합 패턴 (검색 → 상세)

```
1단계: 웹 검색 도구(query="site:x.com {키워드}") → 트윗 URL 획득
2단계: curl oEmbed API → 트윗 전문 획득
```

## 실패하는 방법 (사용하지 말 것)

| 방법 | 결과 | 원인 |
|------|------|------|
| WebFetch | 402 Payment Required | Claude Code의 WebFetch 제한 |
| Nitter | 빈 응답 | Nitter 인스턴스 대부분 종료됨 |
| Wayback Machine | OG 메타태그만 | SPA 렌더링 안 됨 |
| Mobile UA curl | OG 메타태그만 | SPA 렌더링 안 됨 |
| RSS | 엔드포인트 없음 | X는 RSS 지원 중단 |
