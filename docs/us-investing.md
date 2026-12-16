# 헤르메스 미국 주식 사용 가이드

미국 주식과 ETF 시세를 조회하고 자산 변화를 기록합니다. 계좌 주문, 정정, 취소는 지원하지 않습니다. MCP 인증을 통과한 사용자는 계좌를 조회하고 로컬 설정을 바꿀 수 있습니다. 텔레그램 발송 대상과 전송 기능 활성화는 서버에서만 관리합니다.

## 처음 확인할 항목

| 요청 예시 | 사용하는 도구 |
| --- | --- |
| 관심 종목과 알림 설정, 마지막 수집일 보여줘 | `portfolio_settings` |
| QQQ, SGOV, SOXL을 관심 종목으로 저장해 줘 | `portfolio_configure` |
| 보유 종목과 달러 예수금, 평가손익과 비중을 보여줘 | `portfolio_summary` |
| 이번 주 자산 변화와 나스닥100 변화를 비교해 줘 | `portfolio_history` |
| 지금 보유 수량 기준으로 지급일별 예상 배당금 보여줘 | `portfolio_dividends` |
| 장 마감 보고서를 보내기 전에 미리 보여줘 | `portfolio_preview` |

`portfolio_configure`는 넘긴 항목만 바꿉니다. 관심 목록, 알림 규칙, 보고서 종류, 표시 항목은 각각 배열 전체를 교체합니다. 빈 배열은 해당 목록을 비웁니다. 목표 비중은 최대 10종목, 합계 100%입니다. 목표 비중과 방해 금지 시간은 null로 해제합니다. 아래는 저장 가능한 설정 예시입니다.

```json
{
  "watchlist": ["QQQ", "SGOV"],
  "targets": {"QQQ": 70, "SGOV": 30},
  "settings": {
    "reports": ["close", "week"],
    "times": {"week": "1730"},
    "sections": ["balance", "positions", "realized", "indices", "news", "dividends"],
    "indices": ["SPX", "NDX"],
    "quiet": ["2200", "0700"],
    "rules": [
      {"symbol": "QQQ", "metric": "changePct", "op": "lte", "threshold": -3, "cooldownMinutes": 1440}
    ]
  }
}
```

## 시세와 계좌

| 기능 | 도구와 입력 |
| --- | --- |
| 복수 시세 | `us_quotes`에 symbols 최대 20개. 거래소를 찾아 순차 조회하므로 가격 기준 시각이 다를 수 있습니다. |
| 종목 정보 | `us_instrument`에 symbol. 거래소는 NAS, NYS, AMS 중 선택하거나 생략합니다. |
| 주식 분봉과 체결 추이 | `us_intraday`에 symbol, minutes 또는 tape. 분봉은 한 번에 최대 120개입니다. |
| 지수 분봉 | `us_index_minutes`에 SPX, NDX, COMP, .DJI 중 하나를 index로 전달합니다. |
| 시장 탐색 | `us_rankings`, `us_screen`, `us_industries`는 거래소별 조회입니다. 기본값은 NAS입니다. |
| 뉴스 | `us_news`에 symbols를 지정하거나 생략합니다. breaking은 속보 제목을 조회합니다. |
| 주문 관련 조회 | `us_buying_power`에 symbol과 가정 가격 price, `us_order_status`에 open 또는 reserved. 예약 조회 기간은 양끝 포함 7일 이내입니다. |
| 결제와 거래 | `us_settlement_dates`, `overseas_settled_balance`, `overseas_transactions` |
| 기업 일정 | `overseas_dividends`의 type을 all로 지정하면 분할과 합병 등도 포함합니다. |

순위의 metric은 gainers, losers, volume, value, turnover, growth, capitalization, strength, surge, rise, fall, high, low를 지원합니다. 조건 검색은 price, change, volume, per, eps에 최솟값과 최댓값을 배열로 전달합니다. 순위와 조건 검색은 KIS가 반환한 한 페이지 범위입니다. 시세 지연 여부가 확인되지 않으면 unknown으로 표시합니다.

## 자산 기록과 분석

- 계좌가 설정되어 있으면 뉴욕 거래일 정규장 마감 10분 후부터 당일 최초 성공 시 잔고와 최근 28일 전부터의 거래 내역을 운영 SQLite에 저장합니다. 실패하면 5분 간격으로 재시도합니다. 과거에 놓친 잔고를 추정해 채우지 않습니다. 뉴욕 서머타임과 [NYSE 공식 일정](https://www.nyse.com/trade/hours-calendars)의 2026~2028년 휴장·조기 폐장을 반영합니다. 이 범위 밖에서는 평일 기준으로 동작하며 시세 응답의 clock.holidayAdjusted가 false입니다. 임시 휴장과 새 연도 일정은 달력 갱신이 필요합니다.
- 수집 후 온라인 백업을 만들고 별도 복사본에서 무결성, 외래 키, 주요 테이블 조회, 쓰기 후 재열기를 검증합니다. 성공할 때만 DB 옆의 UTC 요일별 파일을 교체합니다. 실패하면 기존 백업을 보존하고 당일 한 시간 간격으로 다시 시도합니다. portfolio_settings의 backup과 backupFailed에서 확인합니다. 최대 7개를 순환합니다. 백업에도 개인 정보가 들어 있으므로 운영 DB와 동일하게 관리합니다.
- 평가 총액은 KIS 원화 총자산을 조회 당시 달러 환율로 나눕니다. 미국 보유 종목 비중과 달러 예수금 비중의 합은 미결제 대금 등으로 100%와 다를 수 있습니다.
- 이력이 2회 이상 있어야 변화를 계산합니다. day, week, month, year는 최신 기록에서 각각 1, 7, 30, 365일 전 또는 그 이전의 가장 가까운 기록을 사용합니다. 기간별 입출금을 모르면 시간가중수익률은 비웁니다. 입출금이 없다고 확인한 경우에만 flows에 빈 객체를 지정합니다. 그 외에는 첫 관측일 이후 기록일을 YYYYMMDD 키로, 장 마감 시점의 달러 순입금을 값으로 전달합니다. 인출은 음수입니다.
- 배당은 현재 수량에 공시된 주당 금액을 곱한 세전 추정치입니다. 월별 및 연도별 합계에는 지급일과 금액이 확인된 달러 배당만 포함됩니다.
- `us_indicators`는 이동평균, 교차, RSI, MACD, 볼린저밴드, ATR, 변동성과 낙폭을 계산합니다. `us_correlation`은 공통 거래일의 수익률을 비교합니다.
- `us_backtest`는 weights에 합계 100인 비중, initial에 초기 달러, monthly에 월 추가 납입액, rebalance에 never, month, quarter, year 중 하나를 받습니다. 기본 기간은 2년입니다. 공통 거래일의 수정종가와 소수점 매매를 가정합니다. 월 첫 거래일 종가에 납입하며 feeBps는 매매대금 기준 예상 수수료입니다. 별도 배당 재투자, 환전, 세금, 슬리피지는 제외합니다. 실제 시작일과 종료일을 확인하세요.

## 헤르메스 기본 봇

헤르메스 연동 시 정기 리포트와 조건 알림은 기본 프로필의 개인 채팅에 전달합니다. 다른 프로필이나 주제별 대화가 열려 있어도 수신 대상은 바뀌지 않습니다. 일반 리포트는 후속 질문에 사용할 수 있도록 개인 대화 기록에 저장을 시도합니다. 대화 기록 저장에 실패해도 이미 전송된 메시지를 다시 보내지 않습니다.

승인 요청은 같은 봇에서 별도의 일회용 버튼으로 받습니다. 버튼과 승인 결과는 에이전트의 대화 기록에 넣지 않습니다. Portcall이 재시작되면 앞서 발급한 버튼은 만료 시까지 사용할 수 없으며, 기존 요청 상태를 확인한 뒤 다시 요청해야 합니다.

## 미리보기와 자동화

미리보기의 report는 open, close, week, month, alerts 중 선택합니다. 계좌 데이터가 담긴 미리보기는 호출자에게만 반환합니다. 텔레그램 승인 알림은 기존대로 동작합니다.

- 투자 메시지 자동 발송은 기본으로 꺼져 있습니다. 서버에서 현재 계좌와 승인용 개인 채팅을 연결하면 해당 조합에서만 발송합니다. 연결은 운영자가 로컬에서만 설정할 수 있습니다. PORTCALL_INVESTMENT_DELIVERY를 명시하면 이 설정이 우선하며, true는 연결 확인 없이 서버에 설정된 수신자에게 발송을 허용합니다. 보고서와 조건 목록의 기본값은 모두 비어 있습니다.
- 뉴욕 거래일 09시와 16시 30분에 장 전·마감 리포트를 예약합니다. 주간과 월간은 각각 해당 기간의 마지막 거래일 17시와 18시입니다. 13시 조기 폐장일에는 기본 마감·주간·월간 시각이 각각 13시 30분, 14시, 15시로 당겨집니다. 기본값과 다른 시각은 유지합니다. 휴장일에는 정기 리포트와 조건 알림을 건너뜁니다. paused로 일시 정지합니다.
- 헤르메스는 시작 시점과 이후 15분마다, 정기 리포트 발송 전에 기본 봇 인증과 지정된 개인 채팅 설정을 확인합니다. 실제 메시지는 보내지 않는 점검이며 수신 여부는 확인할 수 없습니다. 인증된 상세 상태의 hermesCheck에서 결과와 마지막 점검 시각을 확인합니다.
- portfolio_settings의 events에서 최근 25건을 확인합니다. 정기 리포트 사전 점검이 실패하면 blocked로 기록하고 예약 시각부터 30분 이내에 매분 다시 점검합니다. 전송을 시작하면 pending, 성공하면 sent입니다. 전송 결과가 불명확하거나 재시작으로 중단된 전송은 unknown으로 남겨 자동 재전송하지 않습니다.
- 규칙은 최대 20개입니다. price, changePct, volumeRatio, drawdownPct, rsi, sma20GapPct, weightGapPct, exDividendDays를 gte 또는 lte로 비교합니다. 거래량은 전일 대비 배수, 비중 차이는 퍼센트포인트, 배당락은 보유 종목 기준입니다. 기본 점검 간격은 5분, 같은 조건의 재알림 간격은 24시간입니다.
- KIS_STREAM은 별도 선택 사항입니다. 활성화하면 관심 종목의 체결가와 호가를 구독합니다. `us_realtime`에서 상태와 수신 후 60초가 지난 데이터를 확인합니다. 체결 통보에는 추가로 KIS_HTS_ID가 필요합니다. 한국투자증권 공식 예제의 실전 연결은 평문 WebSocket입니다. 구독 키와 HTS ID가 전송되므로 사용 환경을 확인한 후 결정하세요. 체결 통보 본문은 수신 후 복호화합니다.
- 실시간 가격 조건은 시세 수신 시에도 확인합니다. 장시간 연결이 끊긴 동안의 알림과 체결 통보는 복구되지 않을 수 있습니다. 체결 이력은 `overseas_executions`로 재확인합니다.

[한국투자증권 API 목록](https://apiportal.koreainvestment.com/apiservice-summary)과 [해외주식 공식 예제](https://github.com/koreainvestment/open-trading-api/tree/main/examples_llm/overseas_stock)를 참조했습니다.
