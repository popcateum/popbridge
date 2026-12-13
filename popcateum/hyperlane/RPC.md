# Chainnodes와 BlockPI로 PopBridge 운영하기

[노드 설정 예시](node.example.json)는 Popcateum의 자체 gpop RPC와 Ethereum의 Chainnodes, BlockPI를 사용한다. 기존 단일 `rpcEnv` 설정은 계속 동작한다. 이중 검증을 적용하려면 해당 체인에서 `rpcEnv`를 제거하고 예시의 `rpcPool`을 사용한다. 주소나 검증자 정족수를 바꾸는 작업은 필요 없다.

## 1. 배포 전에 RPC 두 곳을 확인한다

1. [Chainnodes](https://www.chainnodes.org/pricing)에서 Ethereum Mainnet용 개인 HTTPS 엔드포인트를 발급한다.
2. [BlockPI](https://docs.blockpi.io/basic-tutorials/api-key/customize-endpoint-advanced-features)에서 Ethereum Mainnet용 개인 HTTPS 엔드포인트를 만들고 **Archive Mode**를 켠다. 무료량 소진 후 종량 결제를 쓸 경우에만 대시보드에서 잔액과 [Pay As You Go](https://docs.blockpi.io/pricing/auto-scaling-and-pay-as-you-go)를 설정한다. 노드가 결제를 활성화하지 않는다.
3. 전체 URL을 각각 서비스의 비밀 환경 변수 `ETH_CHAINNODES_RPC`, `ETH_BLOCKPI_RPC`로 주입한다. API 키가 포함된 URL을 JSON, 명령 인자, Git, Registry에 기록하지 않는다. 제공자 두 곳의 실제 운영 주체가 독립적인지 확인한다. 호스트 중복 검사는 서로 다른 별칭이 같은 인프라를 가리키는 것까지 탐지하지 못한다.
4. 저장소 루트에서 다음 명령을 실행한다. 기존 파일을 덮어쓰지 않으므로 이미 생성한 설정은 직접 병합한다.

```sh
CFG=popcateum/.local/operator/node.json
mkdir -p popcateum/.local/operator
cp -n popcateum/hyperlane/node.example.json "$CFG"
./popbridge rpc-check --config "$CFG" --chain ethereum
./popbridge rpc-status --config "$CFG"
```

`rpc-check`는 운영 지갑 없이 두 곳 각각의 체인 ID, 제네시스, 블록 높이, 과거 상태와 로그 조회를 검사한다. 두 곳에서 공통으로 조회 가능한 블록의 해시와 Merkle Tree의 `count()`도 대조한다. 배포 전 예시처럼 `reorgPeriod`가 미입력 상태이면 이 진단에만 `archiveAfterBlocks`를 깊이로 쓴다. 검사에는 소량의 RPC 요청이 발생한다. 온체인 트랜잭션은 전송하지 않는다.

실행 전에는 [운영 가이드](README.md)와 [배포 가이드](REGISTRY.md)에 따라 실제 컨트랙트, 키, 체인별 서명 대기 블록 수 등을 채운다. `./popbridge check --config "$CFG"`는 이중 RPC 점검에 더해 배포와 역할 설정을 검증한다. `./popbridge node --config "$CFG"`부터 검증자 공지와 대납 비용이 발생할 수 있다.

## 2. 장애 시 동작을 구분한다

| 작업                                  | 기본 경로                                             | 한 곳이 실패한 경우                        |
| ------------------------------------- | ----------------------------------------------------- | ------------------------------------------ |
| 일반 조회, 릴레이어, 직접 수령 증명   | 목록 첫 번째인 Chainnodes                             | 다른 제공자로 자동 전환                    |
| 명시적인 과거 블록 조회와 로그 인덱싱 | 최신 관측 높이보다 128블록 넘게 오래된 요청은 BlockPI | 실패한 구간부터 다른 쪽으로 전환           |
| 검증자의 체크포인트 확인              | 각 제공자에 고정된 독립 경로                          | 새 체크포인트를 확인할 수 없으면 서명 대기 |
| 이미 서명된 메시지 처리               | 유효한 기존 서명과 수신 컨트랙트 기준                 | 정상 RPC가 있으면 계속 처리 가능           |

[Hyperlane 검증자](https://docs.hyperlane.xyz/docs/operate/validators/run-validators)의 `majority`를 사용한다. 두 RPC가 로컬에서 재구성한 동일한 Merkle 기록을 뒷받침해야 한다. 높이가 다를 때의 호환 가능한 기록 비교는 Rust 검증자가 담당한다. 로그 조회는 인덱싱에 쓰며 체크포인트 투표를 대체하지 않는다. 동일 제공자를 두 번 세지 않는다. RPC 수와 온체인 ISM의 검증자 수는 별개다. **RPC 2곳을 쓰더라도 1인 검증자의 서명 키 유출 위험은 남는다.**

- 운영 중 응답이 다시 일치하면 검증자가 진행한다. 재구성 경보가 기록됐으면 [기존 복구 절차](README.md)를 우선한다. 장애를 우회하려고 한쪽을 삭제하거나 `single`로 전환하지 않는다.
- 일반 실행은 시작 시 한 곳의 일시 장애를 허용한다. 양쪽 모두 불통이거나 다른 체인이 감지되면 시작하지 않는다. `check`와 `rpc-check`는 두 곳 모두 통과해야 한다.
- 일시 오류, 시간 초과, HTTP 429 등은 일정 시간 해당 제공자의 호출을 멈춘다. 429의 `Retry-After`와 `backoff_seconds`를 반영한다. 컨트랙트 실행 거절을 성공으로 처리하지 않는다. 전송 재시도는 같은 서명 원문만 사용한다. 응답을 받지 못한 전송은 원래 거래 해시로 처리 여부를 확인한다.
- `eth_getLogs`의 숫자 범위가 너무 크면 제공자별로 절반씩 줄인다. 성공한 전체 크기 페이지가 16회 쌓이면 상한까지 단계적으로 늘린다. 구간 중 하나라도 복구할 수 없으면 전체 요청이 실패한다. 단일 블록 자체가 너무 크면 필터와 제공자의 응답 제한을 확인한다.
- 노드 프로세스 안에서 임시 루프백 포트를 사용한다. 별도 프록시 서버나 인바운드 방화벽 개방이 필요 없다. 에이전트에는 로컬 URL만 전달한다. 이중 RPC를 사용하지 않는 체인에는 기존 직접 연결 방식을 유지한다.

## 3. 사용량과 비용을 확인한다

```sh
./popbridge rpc-status --config "$CFG"
./popbridge rpc-status --config "$CFG" --month 2026-12
```

UTC 월별 누적치를 JSON으로 반환한다. 키나 네트워크 연결 없이 실행 중에도 조회할 수 있다. `requests`와 `methods`는 실제로 시도한 호출을 재시도까지 포함해 센다. `historical`, `failed`, `switches`, `splits`는 과거 요청, 실패, 대체 제공자에 보낸 호출, 범위 제한 응답 횟수다. `units`, `included`, `usedPercent`, `estimatedUsd`는 사용 단위, 월 포함량, 소진율, 예상 초과액이다.

| 예시 설정        | Chainnodes Core                                  | BlockPI Free + PAYG            |
| ---------------- | ------------------------------------------------ | ------------------------------ |
| 월 포함량        | 12,500,000회                                     | 50,000,000 RU                  |
| 초과 비용 추정   | 무료 한도 초과 시 제한 가능, 자동 유료 전환 없음 | 50,000 RU당 USD 0.01           |
| 노드의 요청 제한 | 초당 20회                                        | 초당 15회 및 380 RU            |
| 로그 최초 상한   | 2,000블록                                        | 2,000블록                      |
| 알림             | 70%, 85%, 95%, 100%                              | 같은 비율과 예상 초과액 USD 10 |

- [Chainnodes 제한](https://www.chainnodes.org/docs/FAQs/rate_limits)과 [BlockPI 요금표](https://docs.blockpi.io/pricing/pricing-and-rate-limit), [메서드별 RU](https://docs.blockpi.io/pricing/request-unit-ru/evm-ru-table), [추가 RU](https://docs.blockpi.io/pricing/request-unit-ru)를 기준으로 추정한다. BlockPI의 `archiveMode: true`는 모든 요청에 30%를 추가한다. 실제 대시보드 설정과 일치시킨다. 대용량 응답은 수신 후 추가량을 반영하므로 일시적으로 한도를 초과할 수 있다.
- `providers`는 체인마다 두 곳이다. `rps`, `maxBlocks`, `timeoutMs`, `archiveAfterBlocks`, `historyProvider`는 예시에서 조절한다. `included`와 `usdPerMillion`으로 무료량과 초과 100만 단위당 달러 요율을 재정의할 수 있다. 기타 요청당 요금제에는 `tariff: "requests"`를 쓰고 두 값을 명시한다.
- 실제 청구는 대시보드를 확인한다. `estimatedUsd`는 현재 요금표를 적용한 추정치다. 타 앱, 타 서버, 다른 체인과 공유한 할당량, 운영자 계정의 잔액, 네트워크 가스비와 부가세는 반영하지 않는다. **알림은 지출을 자동 차단하지 않는다.**
- SQLite 파일 `rpc-usage.sqlite`는 기본적으로 `state` 아래 생성된다. 한 서버에서 검증자와 릴레이어를 별도 구성으로 실행하면 각자의 `state`는 분리하고 최상위 `rpcUsageDir`만 같은 절대 경로로 지정한다. 본인 소유의 권한 0700 로컬 디렉터리에서 동일 체인명·제공자 ID로 초당 한도와 월 기록을 공유한다. 운영 중 ID를 바꾸거나 DB를 지우면 집계가 나뉜다.
- `alertPercent`와 `alertUsd`를 넘으면 제공자별·월별로 각 단계에서 한 번씩 stderr에 JSON을 출력한다. 외부 알림이 필요하면 최상위에 `"rpcAlertEnv": "POPBRIDGE_RPC_ALERT_URL"`을 추가하고 운영자가 관리하는 HTTPS 웹훅 주소를 해당 환경 변수로 주입한다. 전송 실패는 로그에 남고 자동 재전송은 하지 않는다. URL, 키, 트랜잭션 본문은 알림에 포함하지 않는다.

## 4. 로컬에서 재현한다

```sh
npm run test:hyperlane --prefix popcateum
./popbridge build
node popcateum/hyperlane/test/rpc-demo.mjs
```

마지막 테스트는 임시 Anvil 체인 두 개, 독립된 모의 RPC 응답 두 개, 실제 Rust 검증자와 릴레이어를 사용한다. 체크포인트 불일치와 한 곳의 장애, 복구 후 재개, 양방향 전달과 사용량 집계를 검증한다. 실제 제공자에 대한 접속과 메인넷 부하 시험은 포함하지 않는다.
