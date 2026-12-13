# PopBridge 자체 운영과 Hyperlane Registry 등록

Popcateum 측이 검증자와 릴레이어를 운영한다. [Hyperlane 공식 Registry](https://docs.hyperlane.xyz/docs/reference/registries)에 공개할 데이터는 체인 정보, 확인된 Core 주소, 선택한 토큰 경로다. [등록 PR](https://github.com/hyperlane-xyz/hyperlane-registry/blob/main/CONTRIBUTING.md)은 운영 대행, HYPER 보상, Explorer 인덱싱이나 Nexus·지갑 내장 브릿지 노출을 보장하지 않는다.

## 변경 범위

| 항목            | 구현한 동작                                                           | 운영 전에 확인할 일                                                 |
| --------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 검증자·릴레이어 | 기존 Rust 프로세스, mTLS 피어, 로컬 서명 검증과 라우터 허용 목록 유지 | 양쪽 출발 체인의 독립 운영자, 서명 키와 정족수 확정                 |
| Core            | Popcateum Core 배포 입력 생성, 기존 Ethereum Core 주소 대조           | 소유자와 업그레이드 권한, 배포 영수증, 체인별 재구성 대기 기준 검토 |
| 출금·입금       | 수신 라우터마다 상대 체인 검증자 집합과 정족수 확인                   | 양쪽 토큰 주소와 초기 공급량, 예치·발행·소각·해제 검증              |
| 수수료          | 직접 수령과 명시적 대납 유지, 유료 중계의 잘못된 IGP 경로 거부        | 대납 예산과 키 분리, 환율·가스 오라클 결정 후 유료 경로 검증        |
| 외부 연동       | 선택적 S3 서명 게시와 ValidatorAnnounce 공지 트랜잭션 작성            | 공개 읽기, 제한된 쓰기, 재구성 감시 및 별도 지갑 제출               |
| Registry        | 체인 초안과 배포 후 파일 생성, 대상 저장소의 스키마 검사              | 최신 공식 저장소와 대조 후 파일별 검토 및 PR                        |

명령은 PopBridge 저장소 루트에서 실행한다. `plan`과 `registry`는 트랜잭션을 전송하지 않는다. `node`와 `validator`는 서명 위치를 온체인에 공지할 수 있고, 릴레이어는 실제 가스비를 지출할 수 있다.

## 1. 체인 정보 검증

```sh
npm ci --prefix popcateum
REG=popcateum/.local/hyperlane-registry
# 작업 사본이 없을 때만 실행한다.
git clone https://github.com/hyperlane-xyz/hyperlane-registry.git "$REG"
git -C "$REG" switch -c add-popcateum
```

이미 준비된 사본에서는 아래부터 실행한다.

```sh
./popbridge registry --registry "$REG"
./popbridge registry --registry "$REG" --write
git -C "$REG" status --short --untracked-files=all
```

첫 명령은 읽기 전용이다. 두 번째 명령은 `chains/popcateum/metadata.yaml`, `chains/popcateum/logo.svg`, `.changeset/add-popcateum.md`를 로컬에 만든다. 배포되지 않은 컨트랙트 주소를 만들거나 토큰의 거래 가능 상태를 표시하지 않는다. 체인 정보만 먼저 제출할지는 별도로 판단한다.

- [체인 정보](registry/metadata.yaml)는 체인·도메인 ID 1213, POP 18자리, 블록 예상 시간 6초를 사용한다. 확인 블록 수 3은 기존 예치 화면에 맞춘 도구 기본값이다. 검증자가 서명하기 전 대기할 `reorgPeriod`는 운영자가 따로 정한다. 블록 수 기반 대기는 비콘 최종성 증명과 다르다.
- [로고](registry/logo.svg)는 [Popcateum 공식 사이트의 단색 SVG](https://popcateum.org/safari-pinned-tab.svg)를 그대로 가져왔다. 공개 전 브랜드 사용 여부를 검토한다.
- 제출 도구는 고정된 두 공개 RPC에서 체인 ID, 블록 0 해시와 현재 블록을 확인하고, 체인별 YAML에서 ID 충돌과 [공식 Ethereum 주소](https://github.com/hyperlane-xyz/hyperlane-registry/blob/main/chains/ethereum/addresses.yaml)를 대조한다. 운영자 전용 RPC와 개인키를 Registry에 내보내지 않는다.
- Ethereum 공용 Mailbox는 `0xc005dc82818d67AF737725bD4bf75435d065D239`를 사용한다. 예시의 인덱싱 시작 블록 18422581은 [이 버전의 원본 에이전트 설정](../../rust/main/config/mainnet_config.json)을 따랐다. 공용 트리의 과거 인덱싱과 서명 복제에 필요한 RPC 쿼터·디스크·시간을 측정한다.

## 2. 배포 설정 만들기

[Foundry·viem 배포 프로젝트](../deploy/README.md)로 직접 배포할 수 있다. 해당 경로의 `verify`가 끝나면 `CFG=popcateum/.local/mainnet/deployments/node.json`과 `ROUTES=popcateum/.local/mainnet/deployments/routes.json`을 사용한다. 이 절의 Hyperlane CLI 배포와 4절의 예제 복사는 생략한다.

### Hyperlane CLI로 배포하는 경우

```sh
CFG=popcateum/.local/operator/node.json
mkdir -p popcateum/.local/operator
cp -n popcateum/hyperlane/node.example.json "$CFG"
```

계획 단계에서는 [예제](node.example.json)의 두 체인별 `owner`, `validators`, `threshold`를 채운다. 소유자와 검증자 주소는 공개 EVM 주소다. 예제 정족수 2/3은 독립 운영 주체가 각각 키를 가질 때 의미가 있다. 개인키는 JSON에 넣지 않는다.

```sh
./popbridge plan --config "$CFG" --out popcateum/.local/plan
```

새 디렉터리에 [Hyperlane CLI](https://docs.hyperlane.xyz/docs/guides/chains/deploy-hyperlane) 입력을 만든다. 이 단계에서 배포 주소, RPC, 서명 키는 필요 없다.

1. `popcateum-core.yaml`은 Ethereum 출발 메시지만 받는 도메인 라우팅 ISM, Merkle 훅과 수수료 0의 필수 훅을 설정한다. Popcateum의 Mailbox와 ProxyAdmin 소유자는 지정한 Popcateum 관리 주소다.
2. `deployments/warp_routes/{POP,ETH}/ethereum-popcateum-deploy.yaml`은 POP ↔ bPOP과 ETH ↔ bETH 두 경로의 설정이다. 양쪽 라우터에 개별 MessageId Multisig ISM을 명시한다. Ethereum에서는 Popcateum 검증자가, Popcateum에서는 Ethereum 검증자가 보낸 서명을 검사한다.
3. 배포용 Registry 작업 사본은 제출용과 분리한다. 먼저 배포용 사본에 체인 정보를 넣고 Hyperlane CLI의 `core deploy`로 Popcateum에만 Core를 배포한다. 이어서 두 Warp 배포 입력을 해당 사본에 배치하고 `warp deploy`에 경로 ID `POP/ethereum-popcateum`, `ETH/ethereum-popcateum`을 각각 지정한다. Popcateum Mailbox는 해당 사본의 Core 배포 결과에서 채운다. Ethereum 공용 Mailbox를 새로 배포하거나 소유권을 바꾸지 않는다.
4. 각 단계에서 실제 송신자·체인 ID, 주소, 업그레이드 권한, 트랜잭션 해시와 배포 블록을 기록한다. 로컬 테스트용 직접 배포 코드는 메인넷에서 사용하지 않는다. 공개망 실행 전 별도 리허설과 보안 검토가 필요하다.

## 3. 자체 운영과 수수료

[노드 운영 가이드](README.md)와 [Chainnodes·BlockPI 연동 가이드](RPC.md)에 따라 실제 주소와 검증자 순서, 운영자별 키 환경 변수 이름, 피어 인증서와 자체 RPC를 설정한다. `./popbridge check --config "$CFG"`는 설정한 역할에 필요한 서명 키와 RPC를 확인한다. 반면 Registry 파일 검증은 양쪽 운영 RPC가 필요하고 서명 키는 읽지 않는다.

- 초기 Popcateum 설정의 `interchainGasPaymaster: null`은 IGP 미배포를 명시한다. Rust 입력에서는 해당 항목에만 영 주소를 쓰고 가스 납부 인덱싱을 끈다. 이 주소는 Registry로 내보내지 않는다.
- Ethereum에서 Popcateum(도메인 1213)으로 보내는 기본 경로는 2026-12-13 조회 시 Merkle 훅으로 폴백했다. 이 경로에는 IGP가 없었다. 출발 가스는 사용자가 지불하고, 목적지 가스는 직접 수령 지갑 또는 승인한 메시지의 릴레이어가 지불한다. POP과 ETH의 교환 비율을 가정하지 않는다.
- 유료 중계는 각 출발 경로에 실제로 결제되는 IGP, 목적지 가스 견적과 환율이 준비된 뒤 검토한다. 필요한 경우 자체 라우터에 결제 훅을 연결한다. 훅 연결 검사만으로 오라클 가격이나 수취인, 지급 능력까지 보증할 수 없다.
- 외부 릴레이어 지원은 [공개 체크포인트 게시](PUBLIC-CHECKPOINTS.md)를 참조한다. 초기에는 mTLS만으로 자체 운영할 수 있다. P2P로만 복제된 파일을 전 세계의 표준 릴레이어가 읽을 수는 없다.

## 4. 배포 검증과 등록 자료

```sh
ROUTES=popcateum/.local/operator/routes.json
cp -n popcateum/hyperlane/registry/routes.example.json "$ROUTES"
```

토큰별로 담보가 있는 방향을 한 번만 입력한다. `origin`의 `sender`는 담보 라우터이고 `destination`의 `recipient`는 합성 토큰 라우터다. ERC-20은 원본 토큰의 `token` 주소, 이름, 심볼, 소수점 자릿수를 입력한다. 노드 설정의 `routes`에는 같은 라우터 쌍을 양방향으로 모두 허용해야 한다.

```sh
./popbridge registry --registry "$REG" --config "$CFG" --routes "$ROUTES"
./popbridge registry --registry "$REG" --config "$CFG" --routes "$ROUTES" --write
git -C "$REG" status --short --untracked-files=all
```

- 공개 RPC에서 배포 코드 유무, 운영 RPC에서 도메인·Mailbox·소유자·라우터 상호 등록·서명자 순서·정족수·발신 훅을 확인한다. `--routes`를 생략하면 검증된 Core 주소와 메타데이터만 내보낸다. 이 단계도 양쪽에 노드의 검증 대상 라우터가 배포돼 있어야 한다.
- Warp 내보내기는 현재 Core ABI, 두 체인, 1:1 변환, 별도 토큰 수수료가 없는 네이티브 또는 ERC-20 담보 경로를 지원한다. 합성 토큰 정보는 컨트랙트에서 읽는다. ETH·POP 외 자산은 별도 심사한다.
- 파일 충돌은 쓰기 전에 거부한다. 최초 메타데이터 초안과 바이트가 같을 때만 배포 정보를 보강한다. 이미 변경된 파일은 새 작업 사본에서 차이를 검토한다. 공식 Registry의 합산 파일은 자동 생성되므로 직접 수정하지 않는다.
- PR에는 제출할 체인·토큰 파일과 해당 changeset만 넣는다. 같은 PR에 Core와 체인 정보를 함께 넣으면 통합 changeset 하나만 선택한다. 배포 영수증, 검증 결과와 자체 운영 범위를 PR 설명에 기록한다. 운영자 상태, 지갑, AWS 프로필, 피어 정보는 제외한다. 이 도구에는 자동 푸시나 PR 제출 동작이 없다.

## 5. 재현과 검증 범위

```sh
npm run test:hyperlane --prefix popcateum
./popbridge build
./popbridge demo --registry "$REG"
```

데모는 Anvil 두 개와 Rust 프로세스를 사용한다. 대상 Registry에서는 JSON 스키마만 읽는다. 임시 디렉터리에 POP·ETH·테스트 ERC-20 파일을 만들고 종료할 때 삭제한다. S3는 모의 저장소로 대체한다.

공식 Registry의 별도 검증 사본에서 Node 24와 저장소에 지정된 pnpm으로 `pnpm install --frozen-lockfile`, `pnpm run test:unit`, `node scripts/validate-file-path.js`, `node scripts/validate-svg.js`, `node scripts/validate-file-data.js`를 실행한다. 빌드가 합산 파일을 갱신하므로 제출 사본과 분리한다.

검증 기준은 Registry `c804832`과 SDK 46.0.0이다. 해당 버전의 정기 RPC 검사에는 `builder([rpc], metadata.chainId)`를 호출하는 호환성 문제가 있다. 별도 검증 사본에서 SDK 46의 `builder({ ...metadata, rpcUrls: [rpc] })`로 호출해 Popcateum RPC의 체인 ID와 블록 조회를 확인했다. 이 테스트 수정은 체인 등록 자료에 포함하지 않는다.
