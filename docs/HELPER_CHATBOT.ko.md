# 이로운도우미: 계약 고객 창구 상담 챗봇

고객 창구(https://go.irowoon.com/package-conditions)의 서류신청 화면에서 연결되는 챗봇입니다.
이 저장소(iroun-api)에는 **답변을 만드는 서버 쪽**만 있습니다. 화면과 대화 저장, 회사 요청 접수는 고객 창구(CRM) 쪽 작업입니다.

## 역할 나누기

| 하는 일 | 어디서 |
|---|---|
| 공고 내용 읽기 | iroun-api. AI 공고 정리가 DB(`iroun_benefits`)에 저장해 둔 조건표·요약·서류를 읽습니다. 공고 원문을 다시 AI에 보내지 않습니다 |
| 자격 판정 | iroun-api의 기존 조건 비교(`matchBenefit`, `openRules`). AI가 판정하지 않습니다 |
| 고객 말 이해·답변 문장 | Claude (기본 `claude-sonnet-5-5`) |
| 대화창 화면, 버튼 | 고객 창구(CRM) |
| 대화·고객 조건 보관 | 고객 창구(CRM). iroun-api는 저장하지 않습니다 |
| 회사에 요청하기 접수 | 고객 창구(CRM). 이 건만 담당자에게 넘어갑니다 |

## 주소와 인증

`POST https://<iroun-api 주소>/api/internal/helper`

- 고객 창구 **서버**에서만 부릅니다. 브라우저에서 직접 부르면(Origin 헤더가 있으면) 거부합니다.
- 헤더
  - `Content-Type: application/json`
  - `X-Timestamp`: 초 단위 현재 시각 10자리. 5분 이상 차이 나면 거부
  - `X-Signature`: 아래 방식의 서명(hex)
- 서명: `HMAC-SHA256(secret, timestamp + "\nPOST\n/api/internal/helper\n" + sha256hex(본문))`
- `secret`: `IROUN_HELPER_SECRET`이 있으면 그 값, 없으면 공고 조회에 쓰는 기존 공용 키 `CRM_APP_PROFILE_SECRET`

```js
import { createHash, createHmac } from "node:crypto";

async function callHelper(body) {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const path = "/api/internal/helper";
  const signature = createHmac("sha256", process.env.CRM_APP_PROFILE_SECRET)
    .update(`${timestamp}\nPOST\n${path}\n${createHash("sha256").update(raw).digest("hex")}`).digest("hex");
  const res = await fetch(process.env.IROUN_API_ORIGIN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Timestamp": timestamp, "X-Signature": signature },
    body: raw,
  });
  return { status: res.status, data: await res.json() };
}
```

## 요청 본문

```json
{
  "action": "greet | chat | request",
  "benefitId": "공고 id (공고 조회 API가 주는 id 그대로, 일반 문의는 helper-general)",
  "message": "고객이 입력했거나 누른 버튼의 글자 (chat만)",
  "history": [{ "role": "customer | helper | staff", "text": "..." }],
  "facts": { },
  "recheck": { "active": false, "key": null, "skipped": [] },
  "docs": { "uploaded": ["사업자등록증명"], "missing": ["견적서"] },
  "conditionChecked": true,
  "customerRef": "고객을 구분하는 임의 값(이름·전화번호 금지). 고객별 속도 제한에 씁니다"
}
```

- `facts`와 `recheck`는 **직전 응답이 돌려준 값을 그대로** 다시 보냅니다. 고객별로 저장해 두면 다른 공고에서도 같은 조건을 다시 묻지 않습니다.
- `history`는 최근 대화 10개면 충분합니다. `helper`의 `text`는 응답 메시지의 제목·요약·항목을 이어 붙인 글이면 됩니다.

## 응답

```json
{
  "benefitId": "...",
  "messages": [{
    "type": "helper", "benefitId": "...", "ai": true,
    "title": "지원 금액", "summary": "최대 300만 원까지 지원해요.",
    "points": [{ "label": "지원액", "text": "점포 개선비 최대 300만 원" }],
    "note": "", "ask": "", "source": "최대지원금액",
    "needsStaff": false, "open": "", "suggestions": ["언제까지 신청해야 하나요?"]
  }],
  "facts": { },
  "recheck": { "active": false, "key": null, "skipped": [] },
  "customerText": "화면과 기록에 남길 고객 글. 개인정보가 들어 있으면 가린 문구가 옵니다",
  "usage": { "model": "claude-sonnet-5-5", "input": 1900, "output": 180 }
}
```

- `ai: true`는 Claude가 쓴 답, `false`는 코드가 만든 안내(인사, 재확인 질문, 판정 결과)입니다.
- 화면 표시 순서: `title` 제목 → `summary` 굵게 → `points` 항목 표(웹 2열, 모바일 세로) → `note` 주의 상자 → `ask` 되묻는 질문 → `suggestions` 버튼.
- `suggestions` 버튼을 누르면 그 글자를 그대로 `message`로 보냅니다.
- 고객 글은 응답의 `customerText`로 저장하세요. 전화번호·주민번호·계좌 등이 들어온 글은 AI에 보내지 않고 가립니다.

### action별 동작

| action | 언제 부르나 | AI 호출 |
|---|---|---|
| `greet` | ‘도움받기’, ‘문의하기’, ‘서류업로드완료’로 대화창에 들어올 때. "‘○○’ 지원사업에 궁금한 점을 말씀해 주세요"와 질문 버튼을 돌려줍니다 | 없음 |
| `chat` | 고객이 글을 보내거나 버튼을 누를 때 | 재확인 버튼 답변은 없음, 그 밖에는 있음 |
| `request` | 고객이 ‘회사에 요청하기’를 확정할 때. `requestSummary`(조건 재확인 결과, 고객이 알려준 조건, 담당자가 확인할 사항, 서류 상태)를 돌려줍니다. 이 요약과 대화 전체를 CRM의 회사 요청에 붙이세요 | 없음 |

### 대표자 조건 재확인

- 고객이 ‘대표자 조건 다시 확인하기’ 버튼을 누르면(`message`가 그 글자) `recheck.active`가 `true`가 되고, 공고 조건표를 하나씩 묻습니다.
- 예/아니오/잘 모르겠어요 버튼 답변은 AI 없이 처리합니다. 글로 답하면 Claude가 뜻을 읽어 조건으로 바꿉니다.
- 결과는 코드가 정합니다: 조건 일치 / 대상 제외 / 담당자 확인 필요 / 마감.

### 오류 코드

| HTTP | code | 화면 처리 |
|---|---|---|
| 401 | `HELPER_AUTH` | 서명·시각 확인 |
| 400 | `HELPER_INPUT` | 요청 형식 확인 |
| 404 | `HELPER_BENEFIT` | 공고 id 확인 |
| 429 | `HELPER_RATE_LIMIT`, `HELPER_DAILY_LIMIT` | "잠시 후 다시 질문해 주세요" |
| 503 | `HELPER_OFF` | 챗봇이 꺼져 있음. ‘회사에 요청하기’만 안내 |
| 500 | `HELPER_ERROR` | "잠시 답변이 어려워요" |

Claude 호출이 실패하면 오류가 아니라 "잠시 답변이 어려워요" 메시지(`ai: false`, `needsStaff: true`)가 200으로 옵니다.

## 서버 설정 (Render iroun-api 환경변수)

| 이름 | 값 | 설명 |
|---|---|---|
| `IROUN_HELPER_ENABLED` | `true` | 이 값이 `true`가 아니면 Claude를 부르지 않습니다(인사·재확인 버튼·요청 요약은 동작) |
| `IROUN_HELPER_API_KEY` | Claude API 키 | 전용 키만 사용합니다. 없으면 AI 답변을 호출하지 않습니다(공고 정리 키 사용 금지) |
| `IROUN_HELPER_MODEL` | (선택) | 기본 `claude-sonnet-5-5`. `claude-haiku-5-5`로 바꾸면 더 싸고 빠릅니다 |
| `IROUN_HELPER_MAX_PER_DAY` | (선택) | 하루 Claude 호출 상한. 기본 1000. 서버가 재시작되면 다시 셉니다 |
| `IROUN_HELPER_SECRET` | (선택) | 챗봇 전용 서명 키(64자 hex). 없으면 `CRM_APP_PROFILE_SECRET` |

고객 한 명당 10분에 30건까지만 Claude를 부릅니다(`customerRef` 기준).

## 고객 창구(CRM) 쪽에서 할 일

1. 서류신청 창 아래 버튼을 **[도움받기] [서류업로드완료]** 로 바꿉니다.
   - 서류업로드완료: 안 올린 서류가 있으면 "서류를 업로드해주세요"와 빠진 서류 이름을 보여 주고, 모두 올렸으면 대화창으로 이동해 `greet`를 부릅니다.
   - 도움받기: 대화창으로 이동해 `greet`를 부릅니다. 대화창 위 [서류 화면으로 돌아가기]로 복귀하며 올려 둔 서류는 유지합니다.
2. 대화창은 지원사업별이 아니라 **고객당 하나의 전체 대화**로 둡니다. 답변마다 어느 사업 기준인지 표시합니다.
3. 대화창 위에 **[회사에 요청하기]** 를 항상 둡니다. 누르면 전달 내용 확인 창 → 확정 시 `request`를 부르고, 받은 `requestSummary`와 대화 전체를 기존 회사 요청(문의)에 붙여 접수합니다. 이 건만 담당자 화면에 나타납니다.
4. 담당자 화면에서 그 요청을 열면 고객이 이로운도우미와 나눈 대화 전체를 볼 수 있게 합니다.
5. 답을 기다리는 동안 "깊은생각중..."을 보여 줍니다.
6. 대화가 저장되므로 개인정보처리방침에 챗봇 대화 저장과 AI 처리 위탁 내용을 추가합니다.

화면 예시는 대표가 보관 중인 `irowoon-helper.zip`의 `ui-reference/예시화면.html`입니다.

## 확인한 것과 아닌 것

- 자동 테스트: `vitest run src/lib/helper-bot.test.ts src/routes/helper.test.ts` (가짜 Claude 응답과 가짜 DB 사용)
- 실제 Claude API, 운영 DB, 고객 창구 화면과 연결한 확인은 하지 않았습니다. 켜기 전에 시험 계정으로 `greet` → `chat` → `request`를 한 번씩 불러 확인하세요.
