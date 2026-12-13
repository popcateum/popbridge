# PopBridge 노드 · Hyperlane Rust

[Foundry·viem 컨트랙트 배포](../deploy/README.md) · [Chainnodes·BlockPI 운영 및 요금 알림](RPC.md) · [자체 운영과 공식 Registry 등록](REGISTRY.md) · [외부 Relayer용 공개 체크포인트](PUBLIC-CHECKPOINTS.md)

이 디렉터리는 [Hyperlane 40c2db3](https://github.com/hyperlane-xyz/hyperlane-monorepo/tree/40c2db375ed233c7dc15fee0d4461d94ea211618)의 [Validator](../../rust/main/agents/validator)와 [Relayer](../../rust/main/agents/relayer)를 빌드하고 운영한다. 현재 검증 범위는 로컬 EVM 두 개와 MessageId Multisig ISM이다. 공개망 배포, 외부 감사, Poprysm 검증자 자동 등록은 완료하지 않았다. 실자산을 보내지 말 것.

이전 [Node.js 실험판](../README.md)과 지갑 UI는 커밋 `8e930340f`에 보관했다. 이전 명령어와 파일도 그대로 사용할 수 있다. 두 구현의 배포 정보, 라우터, 메시지, 피어 프로토콜과 DB는 서로 호환되지 않는다. 기존 지갑 UI는 이 버전의 Warp Route에 아직 연결되지 않았다.

## 1. 빌드와 로컬 검증

저장소 루트에서 실행한다. Rustup, Rust 1.90.0, Node.js 24, npm, OpenSSL, C/C++ 컴파일러, libclang, CMake, pkg-config와 protoc가 필요하다. 최초 빌드는 Rust 및 C++ 의존성을 받아 컴파일한다. 개발용 바이너리는 `rust/main/target/debug`에 위치한다.

```sh
npm ci --prefix popcateum
rustup toolchain install 1.90.0
./popbridge build
npm run test:hyperlane --prefix popcateum
./popbridge demo
```

`./popbridge build --release`로 최적화 빌드를 선택하면 실행 명령에도 `--release`를 붙인다. macOS 27에서 Apple 링커 오류가 발생할 수 있어 설치된 macOS 26 SDK와 Rust에 포함된 LLD를 자동으로 선택한다. `RUSTFLAGS`를 직접 지정하면 `--cfg tokio_unstable`도 포함해야 한다.

`demo`는 무작위 포트의 Anvil 두 개와 임시 키를 사용한다. 네트워크 이름은 `poptest`와 `ethtest`다. 외부 RPC와 실제 자산이 필요 없다. 각 체인에 원본 Mailbox, MerkleTreeHook, ProtocolFee, InterchainGasPaymaster, ValidatorAnnounce, StorageMessageIdMultisigIsm과 Warp Router를 배포한다. 로컬 테스트의 직접 배포 및 초기화 방식은 공개망 배포용으로 사용하지 않는다.

- 출발 체인별로 검증자 3명을 등록하고 각 2명만 가동한다. 실제 Rust 프로세스 4개가 공지 트랜잭션을 보내고 서명한다. ISM의 정족수와 일치하지 않는 설정도 거부하는지 검사한다.
- 운영자 두 명이 서로 다른 상태 디렉터리에서 서명을 교환한다. Relayer 실행 전에 사용자가 직접 수령하고 중복 처리가 거부되는지 검사한다.
- 별도 운영자의 Rust Relayer를 시작한다. 메시지 두 건 중 지정한 한 건만 대납하는지 검사한다. 경로 전체를 허용한 별도 상태에서 나머지 메시지를 중계한다. 같은 DB로 재시작한 후에도 새 메시지를 처리하는지 검사한다.
- POP ↔ bPOP, ETH ↔ bETH, TEST ↔ bTEST를 왕복하고 예치량과 발행량, 수령 계정을 확인한다. TEST는 실험용 ERC-20이다.
- 종료할 때 테스트 프로세스와 임시 상태를 정리한다. 진단 로그는 `POPBRIDGE_DEMO_VERBOSE=1 ./popbridge demo`로 볼 수 있다.

## 2. 운영자별 준비

새로 배포할 때는 [컨트랙트 프로젝트](../deploy/README.md)의 절차에 따라 양쪽 라우터를 연결하고 검증한다. 검증 후에는 아래 예제 대신 생성된 `popcateum/.local/mainnet/deployments/node.json`을 운영 디렉터리로 복사해 사용한다. mTLS를 사용하면 해당 사본에 `"peers": "./p2p/peers.json"`을 추가한다.

양쪽 체인에 Hyperlane Core와 서로 등록된 Warp Route가 필요하다. 수신 라우터는 MessageId Multisig ISM 유형 5를 사용한다. 발신 검사는 라우터별 훅과 Mailbox의 기본·필수 훅을 따라가며 기본 훅 래퍼, 도메인 폴백, 정적 집계 구성에서도 지정한 MerkleTreeHook이 한 번 실행되는지 확인한다. 미지원 훅과 순환 경로는 거부한다.

토큰별 컨트랙트는 [HypNative](../../solidity/contracts/token/HypNative.sol), [HypERC20](../../solidity/contracts/token/HypERC20.sol), [HypERC20Collateral](../../solidity/contracts/token/HypERC20Collateral.sol)을 사용한다. 새 토큰의 양방향 경로를 `routes`에 추가하면 같은 검증자와 Relayer를 공유한다. 새로 허용한 기존 경로의 과거 미처리 메시지는 별도 확인한다.

```sh
mkdir -p popcateum/.local/operator
cp popcateum/hyperlane/node.example.json popcateum/.local/operator/node.json
./popbridge peer-init --dir popcateum/.local/operator/p2p
```

[설정 예제](node.example.json)의 `REPLACE_` 값을 배포 결과와 대조해서 교체한다. `state`와 `peers`는 설정 파일 기준 상대 경로다. 두 체인의 블록 시간과 정족수는 예시다.

`owner`는 해당 체인의 모든 지정 라우터를 관리하는 공개 주소이며 Popcateum에서는 Mailbox 소유자와도 일치해야 한다. Ethereum의 공용 Mailbox 소유권에는 영향을 주지 않는다. 신규 등록에서 두 체인의 소유자 주소가 모두 필요하다. 예전 설정으로 노드만 실행할 때는 이 필드를 생략할 수 있다.

| 설정                        | 입력 기준                                                                                                                                                 |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chainId`, `domainId`       | EVM 체인 ID와 Mailbox의 도메인을 각각 확인                                                                                                                |
| `genesisHash`, `startBlock` | 블록 0의 해시와 Mailbox 배포 블록 번호                                                                                                                    |
| `blockTime`, `reorgPeriod`  | 평균 블록 시간(초)과 서명 전 기다리는 블록 수. 양수로 설정. 블록 수 기반 대기는 비콘 최종성 증명이 아님                                                   |
| `validators`, `threshold`   | 그 체인에서 출발한 메시지를 검증하는 **도착 체인의 ISM**과 동일한 주소 순서와 정족수                                                                      |
| `validator.keyEnv`          | 해당 체인의 체크포인트 서명 키를 담은 환경 변수 이름. 최초 ValidatorAnnounce 공지에 쓸 해당 체인의 가스비 필요                                            |
| `rpcEnv`                    | 단일 HTTP(S) RPC 환경 변수 이름. 자체 gpop 연결에 사용                                                                                                    |
| `rpcPool`                   | [두 제공자의 검증과 자동 전환](RPC.md). 같은 체인의 `rpcEnv`와 함께 사용하지 않는다. Ethereum 예시는 `ETH_CHAINNODES_RPC`와 `ETH_BLOCKPI_RPC`를 사용한다. |
| `routes`                    | 방향마다 출발 라우터 주소 `sender`와 도착 라우터 주소 `recipient`. 사용자의 지갑 주소와 구분                                                              |
| `metricsPort`               | 서로 다른 로컬 포트. `http://127.0.0.1:<port>/metrics`로 확인                                                                                             |

키는 `0x` 접두사가 있는 32바이트 값으로 서비스 환경에서 주입한다. 비밀값은 설정 파일, 명령줄, 저장소에 기록하지 않는다. 런처는 역할에 필요한 변수만 자식에게 전달한다. 같은 호스트의 환경 접근 권한을 제한하고 독립 운영자마다 별도 계정과 키를 사용한다.

### 피어 설정

1. `node.pem` 공개 인증서만 교환한다. 별도 신뢰 경로로 SHA-256 지문을 대조한다. `node.key`는 공유하지 않는다.
2. 발급된 `peers.json`의 `peers`에 상대 인증서 파일과 접속 정보를 넣는다. [인증서와 접속 방향 예제](../docs/P2P.md)를 참고한다. 수신 전용은 상대 `cert`만 등록한다. 송신 측은 `host`와 `port`를 추가한다. 검증자 키와 TLS 키는 별개다.
3. 모든 운영자가 동일한 체인 목록, 제네시스, 코어 주소, 검증자 순서 및 정족수를 사용해야 한다. 체인별로 자신의 RPC와 키, 디렉터리를 선택한다. 피어 연결 자체로 서명 권한을 획득할 수 없다.

`peers`를 생략하면 자체 체크포인트만 사용한다. 정족수가 여러 명이면 독립 운영자 간 피어 연결을 구성해야 한다. 서명을 복구하는 동안에는 처리 지연이 있을 수 있다.

### 실행

```sh
CFG=popcateum/.local/operator/node.json
./popbridge check --config "$CFG"
./popbridge node --config "$CFG"
```

`check`는 설정된 역할의 키, RPC, 제네시스, 코어 컨트랙트, 라우터 상호 등록과 해당 체인의 수신 ISM을 검사한다. 트랜잭션을 보내지 않는다. `node`는 각 `validator` 블록당 Rust Validator 한 개와 선택적인 `relayer` 블록당 Rust Relayer 한 개를 실행한다. 예제의 기본값은 검증자 전용이다.

역할을 분리할 때는 아래 명령 중 하나를 선택한다. 별도 실행마다 다른 상태 디렉터리와 피어 인증서, 포트를 사용한다. 운영하지 않는 역할의 설정 블록은 제거한다.

```sh
./popbridge validator --config "$CFG" --chain popcateum
./popbridge validator --config "$CFG" --chain ethereum
./popbridge relayer --config "$CFG"
```

`validator --chain`은 선택한 출발 체인의 RPC와 서명 키만 읽는다. Relayer는 양쪽 RPC와 목적지별 가스 키를 사용한다. 서비스 관리자는 런처를 감독하고 자식 프로세스까지 함께 종료하도록 설정한다. SIGINT·SIGTERM은 전체 종료를 요청하며, 예기치 않은 자식 종료 시 나머지 프로세스를 정리하고 실패를 반환한다. `state`는 한 프로세스 그룹 전용이며 소유자만 접근할 수 있어야 한다. 기존 서명 기록과 DB를 보존하고 같은 검증자 키로 두 인스턴스를 동시에 실행하지 않는다.

## 3. 도착 가스비

출발 체인 트랜잭션 비용은 사용자가 낸다. POP과 ETH의 교환 비율이 없을 때는 직접 수령으로 시작하고, 대납 테스트는 소액만 충전한 별도 계정과 승인한 메시지로 한정한다.

**사용자 직접 수령**. 체크포인트가 모인 운영자의 상태 디렉터리에서 아래 명령을 실행한다. 사용자 개인키는 필요 없다.

```sh
./popbridge proof --config "$CFG" --chain popcateum --tx "$SOURCE_TX"
```

배치 전송은 `--id "$MESSAGE_ID"`를 추가한다. 명령은 출발 영수증과 경로, 서명 정족수, 처리 여부를 확인하고 도착 체인의 `Mailbox.process`를 시뮬레이션한다. 출력에서 `chainId`를 확인하고 사용자가 지갑으로 `to`, `data`, `value`를 제출해야 지급된다. 명령 자체는 전송하지 않는다.

**운영자 대납**. 아래 `relayer` 블록을 설정 최상위에 추가한다. `sponsoredMessages`에는 승인한 Hyperlane 메시지 ID를 입력한다. 트랜잭션 해시와 다르다.

```json
{
  "relayer": {
    "mode": "sponsored",
    "sponsoredMessages": ["REPLACE_APPROVED_MESSAGE_ID"],
    "keyEnvs": { "popcateum": "POP_GAS_KEY", "ethereum": "ETH_GAS_KEY" },
    "metricsPort": 9313,
    "gasLimit": 650000
  }
}
```

`"sponsoredMessages": "all-on-listed-routes"`는 등록한 경로에서 요청된 **모든** 메시지를 대납한다. 테스트에서만 사용한다. `gasLimit`은 건별 추정 가스량 제한이며 일일 예산, 가스 단가, 사용자별 요청 횟수는 제한하지 않는다. 이전 실험판의 예산 정책과 전송별 `sponsored` 필드는 Warp Route로 이전하지 않았다. 설정은 시작 시 읽는다. 승인 목록 변경 시 과거 메시지 재인덱싱 여부 및 처리 중인 건을 확인한다.

**IGP**. 가격과 목적지 가스 정책을 설정한 Interchain Gas Paymaster와 결제 훅이 있는 경우에만 `mode`를 `igp`로 바꾸고 `sponsoredMessages`를 제거한다. 각 발신 경로에서 지정한 IGP가 정확히 한 번 호출되어야 한다. 원본 `onChainFeeQuoting` 정책의 `1/1`은 견적 전액을 뜻한다. 유료 경로에는 별도의 종단 간 검증이 필요하다.

## 4. 운영 범위

- Rust 코어의 변경은 `POPBRIDGE_NODE=1`에서만 적용한다. 관리 HTTP는 루프백에 바인딩하고 전용 Mailbox에 대해 공개 Explorer의 기본 조회를 사용하지 않는다. Relayer는 `file://checkpoints/<domainId>/<lowercase-validator>`와 정확히 일치하는 공지만 읽는다. 이 포크에서 빌드한 바이너리를 사용한다.
- Node.js 런처가 기존 TLS 1.3 전송 모듈을 재사용한다. 서명을 생성하는 코드는 Rust Validator다. 피어는 출발 도메인, 훅, 메시지 ID, 인덱스와 루트에 대한 서명을 검증한 후 각자 로컬에 복제한다. 중앙 서명 서버, 공유 볼륨, S3 없이 동작한다.
- 신뢰 모델은 고정된 검증자 정족수다. 피어 검색, 블록체인 합의 참여, Poprysm 연동은 포함하지 않는다. 승인된 서명자는 스스로 신뢰할 수 있는 RPC를 운영해야 한다. 재구성 경보가 발생하면 해당 경로를 중지하고 모든 운영자의 로그와 확정 이력을 대조한다. 로컬 재구성 경보 파일은 피어에 자동 전파되지 않는다.
- 이 버전은 운영자별 로컬 체크포인트와 명시적인 피어 연결을 가정한다. 공개 Hyperlane Relayer 지원이나 다른 운영자의 S3·GCS 저장소를 자동으로 사용하지 않는다.
