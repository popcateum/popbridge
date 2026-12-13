# PopBridge 컨트랙트 배포

Foundry로 [저장소의 Hyperlane Solidity 소스](../../solidity/contracts)를 컴파일하고 viem으로 배포, 연결, 검증한다. 대상은 Popcateum 1213과 Ethereum 1이다. 아래 명령의 기준 디렉터리는 `popbridge/popcateum`이다.

| 체인      | 새로 만드는 구성                                                                                                                         | 상대 체인에서 오는 메시지  |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Popcateum | Mailbox 프록시, MerkleTreeHook, ValidatorAnnounce, DomainRoutingIsm, 수수료 0의 ProtocolFee, ProxyAdmin, 수신 ISM, POP 예치 라우터, bETH | Ethereum 출발 검증자 서명  |
| Ethereum  | ProxyAdmin, 수신 ISM, ETH 예치 라우터, bPOP                                                                                              | Popcateum 출발 검증자 서명 |

Ethereum은 [기존 설정](../hyperlane/node.example.json)의 공용 Mailbox `0xc005dc82818d67AF737725bD4bf75435d065D239`를 재사용한다. 공용 Core의 소유권이나 설정을 바꾸는 호출은 없다. 같은 경로에 [기존 Hyperlane CLI 배포 절차](../hyperlane/REGISTRY.md)를 중복 실행하지 않는다. 기존 실험판의 `npm run deploy`와 배포 파일도 분리한다.

- POP를 예치하면 Ethereum에서 bPOP를 발행한다. bPOP를 소각하면 Popcateum에서 POP를 돌려받는다. ETH와 bETH는 반대 방향이다. 두 경로는 각각 18자리, 단위 변환 1대1, 초기 발행량 0이다. POP와 ETH 사이의 교환 기능은 없다.
- [Core](src/BridgeCore.sol)와 [라우터](src/BridgeRoutes.sol)를 체인별로 두 트랜잭션에 나눠 생성한다. 각 프록시는 해당 생성 거래 안에서 초기화한다. 구현 컨트랙트는 초기화를 잠근다. 두 배포 기록 컨트랙트에는 생성 후 관리 권한이 없다.
- 한 체인의 두 라우터가 상대 체인의 MessageId Multisig ISM 하나를 공유한다. 같은 소유자가 라우터와 ProxyAdmin, 수신 ISM을 관리한다. Popcateum에서는 이 주소가 새 Core도 관리한다. ISM 검증자 변경은 두 경로에 함께 적용된다.
- 기본 운영 방식은 수신자가 목적지 가스를 지불하는 직접 청구다. Popcateum IGP와 자동 대납은 설정하지 않는다. 운영자 대납은 [노드 설정](../hyperlane/README.md)에서 별도 예산과 서명자로 활성화한다. 출발 체인 훅 비용은 달라질 수 있으므로 전송 시마다 견적을 다시 확인한다.

## 1. 설치와 리허설

Node.js 24와 npm을 권장한다. npm 잠금 파일에 Forge, Anvil, viem과 OpenZeppelin 버전을 고정했다. 플랫폼별 바이너리가 필요하므로 optional 의존성을 포함한다. 첫 빌드에서 Forge가 solc 0.8.33을 내려받는다.

```sh
cd popbridge/popcateum
npm ci
npm run bridge:build
npm run test:deploy
npm run test:hyperlane
```

- `test:deploy`는 Foundry 단위 테스트와 두 로컬 Anvil을 이용한다. 임시 키로 2/3 서명, 배포 재개, 양방향 라우터 연결, 기존 PopBridge 청구 코드, 중복 처리 거부, 두 자산의 예치·발행·소각·반환을 확인한다. Ethereum 공용 Core 역할은 로컬 테스트 계약이 맡는다.
- 선택적으로 `POP_RPC`와 `ETH_CHAINNODES_RPC`를 환경에 주입하고 `npm run test:deploy:fork`를 실행한다. 기본적으로 각 체인의 최신 높이에서 12블록 전의 블록을 고정한다. 출력된 높이를 `POP_FORK_BLOCK`과 `ETH_FORK_BLOCK`으로 지정해 같은 높이에서 재검사할 수 있다. 두 메인넷의 상태를 읽은 로컬 포크에서 배포, 전송 견적, 네이티브 예치, Merkle 삽입을 검사한다. RPC 조회량은 사용하지만 실제 거래는 전송하지 않는다. 서명과 반환은 별도의 로컬 왕복 테스트에서 확인한다.
- `npm run bridge:forge -- build --sizes`로 크기를 확인할 수 있다. 배포 바이트코드를 다시 만들 때는 같은 저장소 버전, 잠금 파일, [컴파일 설정](foundry.toml)을 보관한다.

## 2. 운영 입력

```sh
mkdir -p .local/mainnet
CFG=.local/mainnet/operators.local.json
OUT=.local/mainnet/deployments
cp -n deploy/operators.example.json "$CFG"
```

[설정 예제](operators.example.json)의 두 체인 값을 채운다. 개인키와 RPC URL은 파일에 넣지 않는다.

| 필드                      | 입력 기준                                                                                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deployer`                | 배포 가스비를 낼 EOA 공개 주소                                                                                                                                                         |
| `owner`                   | 라우터 연결, 검증자 변경과 업그레이드를 승인할 주소. EOA 또는 해당 체인에서 사용 가능한 멀티시그                                                                                       |
| `validators`, `threshold` | 이 체인에서 출발한 메시지에 서명할 검증자의 공개 주소를 순서대로 입력한다. 예시 2/3은 독립된 키 3개 중 2개를 요구한다. 1명과 정족수 1도 지원하며 키 하나가 전체 경로를 승인할 수 있다. |
| `reorgPeriod`             | 노드의 출발 체인 재구성 대기 블록 수. 예시 64는 운영 확정값이 아니다.                                                                                                                  |
| `confirmations`           | 배포 및 연결 거래의 영수증 확인 수. 노드의 재구성 대기와 별개다.                                                                                                                       |
| `maxTxFeeWei`             | 각 거래의 최대 가스비를 양의 정수 문자열로 지정한다. 0.01 단위의 네이티브 코인은 `"10000000000000000"` wei다. 체인별 예산을 직접 정한다.                                               |

배포 스크립트는 환경에서 아래 변수만 해당 단계에 사용한다. 키는 `0x`로 시작하는 32바이트 값이다. 시크릿 관리 도구로 필요한 프로세스에만 전달한다. 검증자와 릴레이어 키는 필요하지 않다.

| 용도               | Popcateum          | Ethereum                                |
| ------------------ | ------------------ | --------------------------------------- |
| RPC                | `POP_RPC`          | `ETH_CHAINNODES_RPC`, `ETH_BLOCKPI_RPC` |
| Core와 라우터 생성 | `POP_DEPLOYER_KEY` | `ETH_DEPLOYER_KEY`                      |
| 소유자 직접 연결   | `POP_OWNER_KEY`    | `ETH_OWNER_KEY`                         |

## 3. 전송 전 확인

```sh
npm run bridge -- plan --config "$CFG"
npm run bridge -- check --config "$CFG"
```

`plan`은 RPC나 키 없이 계획 ID, 생성 코드 해시, 소유자와 수신 검증자를 출력한다. `check`부터 양쪽 RPC를 사용한다. [Chainnodes와 BlockPI](../hyperlane/RPC.md)의 체인 ID, 제네시스, 과거 조회 및 확정 블록 일치를 확인하고 Ethereum 공용 Core와 Popcateum 방향 훅 경로를 점검한다.

`check`는 각 체인의 **다음 생성 거래**만 추정한다. Core가 생성돼야 실제 주소를 입력으로 받는 라우터의 가스를 추정할 수 있다. `gas`는 추정값에 15% 여유를 더한 값이고 `feeLimitWei`는 이 한도에 EIP-1559 최대 가스 단가를 곱한 값이다. `withinBudget`과 `funded`를 확인한다. 배포 시 거래마다 다시 검사한다. 예산은 거래별로 적용되므로 전체 비용에는 체인별 생성 2건과 연결 2건을 포함한다.

## 4. 실제 배포와 연결

**아래에서 `--broadcast`가 있는 명령은 메인넷 거래를 전송하며 가스비가 발생한다.** 송신 계정에 다른 대기 거래가 없을 때 한 명령씩 실행한다. 배포를 완료해도 상대 라우터 연결 전에는 전송 경로가 열리지 않는다.

```sh
npm run bridge -- deploy --config "$CFG" --chain popcateum --broadcast
npm run bridge -- deploy --config "$CFG" --chain ethereum --broadcast
npm run bridge -- check --config "$CFG"
npm run bridge -- link --config "$CFG"
```

`$OUT/addresses.json`에서 각 체인의 프록시, 구현체, 소유자, ISM과 영수증을 확인한다. `link`는 소유자 주소로 호출을 시뮬레이션하고 남은 연결의 체인 ID, 송신자, 대상 프록시, 값과 calldata를 출력한다. 이미 설정된 다른 상대 주소는 교체하지 않는다.

- 멀티시그로 관리하면 출력의 `from`이 소유자와 일치하는지 확인한다. 해당 체인의 지갑에서 `to`, `value`, `data`로 승인한다. 양쪽 `link-synthetic` 확인 후 `link-native`를 승인한다. 거래 확정을 기다린 뒤 다시 `link`를 실행한다.
- EOA로 관리하면 아래 순서로 실행한다. 첫 호출은 bETH를 연결한다. 둘째 호출은 bPOP와 ETH를 연결한다. 마지막 호출은 POP를 연결한다. 상대 체인의 합성 라우터 연결이 확인될 때까지 네이티브 연결을 보류한다. `pending`이 비면 양쪽 연결이 완료됐다.

```sh
npm run bridge -- link --config "$CFG" --chain popcateum --broadcast
npm run bridge -- link --config "$CFG" --chain ethereum --broadcast
npm run bridge -- link --config "$CFG" --chain popcateum --broadcast
```

네이티브 라우터가 연결되면 누구나 직접 컨트랙트를 호출해 예치할 수 있다. 검증자 서명과 수신 경로가 준비되지 않으면 청구가 지연된다. 실자산을 받기 전에 업그레이드 권한과 서명 키 관리, 계약 감사, 장애 대응, 검증자 동기화와 소액 왕복을 별도로 확인한다. 이 구성에는 별도 예치 한도나 긴급 중지 모듈을 추가하지 않았다.

## 5. 온체인 검증과 노드 인계

```sh
npm run bridge -- verify --config "$CFG"
```

생성 거래 입력과 블록 해시, 배포된 코드의 존재, 프록시 관리자와 구현체, 소유자, ISM 순서와 정족수, 훅, 양방향 상대 주소, 토큰 정보와 전송 견적을 확인한다. 기존 노드의 `preflight`와 Warp Registry 검사도 통과해야 아래 파일이 생성된다. 탐색기 소스 등록이나 Registry PR은 별도 작업이다.

- `$OUT/node.json`에 실제 Core 주소, 시작 블록, RPC 환경 변수 이름과 네 방향 허용 목록이 담긴다. 노드 운영용 사본에 [피어 설정과 서명자](../hyperlane/README.md)를 추가한다. Ethereum은 기존 공용 트리의 시작 블록을 유지한다.
- `$OUT/routes.json`은 [Registry 등록 절차](../hyperlane/REGISTRY.md)에 전달하는 두 네이티브 경로의 명세다. 저장소 루트에서 `--config popcateum/.local/mainnet/deployments/node.json --routes popcateum/.local/mainnet/deployments/routes.json`으로 지정한다.
- 같은 파일은 재사용하며 변경된 운영 파일은 덮어쓰지 않는다. 원본 결과와 노드 운영용 사본을 구분한다.

## 중단 후 재개

`$OUT`을 배포별로 보관한다. `plan.json`은 첫 전송 전 계획을 고정한다. 각 거래의 해시와 nonce를 전송 전에 저장하고 성공 시 별도 영수증을 남긴다. 개인키, RPC URL, 서명된 원문은 저장하지 않는다.

같은 설정과 빌드에서 중단된 명령을 다시 실행하면 기존 해시부터 확인한다. 이미 성공한 계약을 다시 생성하지 않는다. 주소, 검증자, 정족수 또는 코드가 달라진 계획은 거부한다. 가스비 상한과 확인 수는 조정할 수 있다.

거래가 보이지 않거나 실패했다면 두 RPC와 탐색기에서 해시, nonce, 대체 거래, 영수증과 생성 주소를 대조한다. 미확정 거래를 자동 재전송하거나 다른 거래로 교체하지 않는다. 기록을 지우고 처음부터 실행하면 중복 배포될 수 있다.
