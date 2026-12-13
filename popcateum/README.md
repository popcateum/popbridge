# PopBridge · Popcateum ↔ Ethereum

Hyperlane을 포크해서 만든 양방향 EVM 브릿지입니다. 이 디렉터리에서 컨트랙트, MetaMask와 OKX Wallet 등 EVM 지갑 연결 화면, 검증자와 릴레이를 실행할 수 있습니다. 현재 단계는 로컬 통합 테스트용입니다. 외부 감사, 실제 지갑 승인 및 실체인 검증 전에는 실제 자산을 예치하지 마세요.

| 출발           | 도착           | 처리                         |
| -------------- | -------------- | ---------------------------- |
| Popcateum POP  | Ethereum bPOP  | POP 예치 후 ERC-20 발행      |
| Ethereum bPOP  | Popcateum POP  | bPOP 소각 후 예치된 POP 반환 |
| Ethereum ETH   | Popcateum bETH | ETH 예치 후 ERC-20 발행      |
| Popcateum bETH | Ethereum ETH   | bETH 소각 후 예치된 ETH 반환 |

`1 POP = 1 bPOP`, `1 ETH = 1 bETH`는 각각 같은 원본 자산의 수량 관계입니다. POP을 보내면 Ethereum에서 **bPOP**을 받습니다. 이 경로에는 POP과 ETH의 교환이나 환율 계산이 없습니다. bPOP과 bETH는 가스비로 쓸 수 없습니다.

| 방식      | 출발 체인                         | 도착 체인                                                                                  |
| --------- | --------------------------------- | ------------------------------------------------------------------------------------------ |
| 직접 수령 | 사용자가 승인 및 전송 가스비 지불 | 사용자가 도착 체인으로 전환한 뒤 수령 트랜잭션에 서명하고 가스비 지불                      |
| 대납 요청 | 사용자가 승인 및 전송 가스비 지불 | 정책에 맞으면 운영자 릴레이가 도착 체인 코인으로 전액 부담. 지원이 거절되면 직접 수령 가능 |

[대납 초기 설정과 예산 산정](docs/SPONSORSHIP.md) · [네트워크 배포와 운영](docs/OPERATIONS.md) · [독립 노드 P2P 설정](docs/P2P.md) · [브라우저 테스트](browser/README.md)

## 로컬에서 시작하기

포크 전체를 받은 뒤 `popcateum/`에서 실행합니다. Node.js 24와 npm을 권장합니다. 상위 Hyperlane 프로젝트의 Solidity 소스를 직접 컴파일하므로 이 디렉터리만 복사하면 빌드되지 않습니다.

```sh
git clone --branch feat/popbridge-evm https://github.com/popcateum/popbridge.git
cd popbridge/popcateum
npm ci
npm run demo
```

[http://127.0.0.1:4180](http://127.0.0.1:4180)에서 실행합니다. 독립 Anvil 두 개에 실제 컨트랙트를 배포하고 임시 검증자 3개와 대납 계정을 준비합니다. 로컬 환경에서만 두 방향 모두 대납이 켜집니다. Ctrl+C로 종료하면 임시 체인과 서명, 서비스 DB가 사라집니다. 브라우저 기록은 별도로 남습니다.

### MetaMask · OKX Wallet 등으로 왕복 확인

1. 테스트용 EVM 계정이 있는 브라우저에서 엽니다. 지갑이 여러 개 감지되면 상단 **지갑 선택**에서 MetaMask, OKX Wallet 등 사용할 지갑을 직접 고르고 **지갑 연결**을 누릅니다. 지갑이 하나면 해당 지갑의 이름이 연결 버튼에 표시됩니다. 연결 후 공개 주소를 확인합니다. 지갑 시드나 개인키를 사이트에 입력하지 마세요.
2. 같은 디렉터리의 다른 터미널에서 `npm run fund:demo -- <공개주소>`를 실행합니다. 꺾쇠까지 실제 주소로 대체합니다. 실행 중인 로컬 Anvil 두 개에서만 잔액을 각각 최소 10 테스트 POP과 10 테스트 ETH로 맞춥니다. 별도 포트를 사용했다면 주소 뒤에 `--port 4181`처럼 지정합니다.
3. Popcateum에서 POP을 선택하고 본인의 Ethereum 수신 주소와 수량을 확인합니다. 직접 수령을 고르고 비용을 확인한 뒤 전송합니다. 지갑이 미등록 네트워크로 응답하면 앱이 네트워크 추가와 전환을 요청합니다.
4. 서명이 모이면 전송 내역에서 Ethereum으로 전환합니다. 예상 ETH 가스비를 확인하고 **직접 수령 서명**을 승인합니다. 도착 지갑에 bPOP이 발행됩니다.
5. 반대로 Ethereum에서 bPOP과 대납을 선택합니다. 필요한 경우 해당 수량만큼 토큰 사용을 승인하고 전송합니다. 릴레이가 도착 가스를 내면 Popcateum의 POP 잔액이 반환 수량만큼 증가합니다. ETH와 bETH도 같은 방법으로 확인합니다.

데모 체인 ID는 Popcateum `31337`, Ethereum `31338`입니다. RPC 포트는 시작 시마다 달라지므로 지갑에 같은 ID가 이미 있으면 터미널에 출력된 주소와 비교하세요. 미등록 체인을 직접 등록해야 하는 경우 [OKX의 사용자 지정 RPC 안내](https://web3.okx.com/help/how-do-i-add-a-custom-rpc-to-the-okx-web3-wallet)를 확인하세요. 지갑 버전이 로컬 HTTP RPC를 거부하면 격리된 테스트넷의 HTTPS RPC에서 실제 지갑을 검증합니다. 잠금 해제된 Anvil을 인터넷에 노출하지 마세요.

웹 앱은 [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963)으로 브라우저의 여러 지갑을 찾고 [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)으로 선택한 지갑에만 요청합니다. 구형 주입 방식인 `window.ethereum`, `window.ethereum.providers`, `window.okxwallet`도 확인합니다. 지갑이나 계정 변경 시 기존 받는 주소와 견적을 초기화합니다. 앱에 지갑이 표시되지 않는 경우 확장 프로그램이 설치된 브라우저에서 같은 주소를 여세요. WalletConnect QR 연결과 지갑 앱 내 브릿지 목록 등록은 포함하지 않습니다.

## 코드 구조

- [PopCore](contracts/PopCore.sol)는 포크의 [Mailbox](../solidity/contracts/Mailbox.sol)와 [MerkleTreeHook](../solidity/contracts/hooks/MerkleTreeHook.sol)을 양쪽에 배포합니다. 기본 프로토콜 수수료는 0이며 별도 IGP를 사용하지 않습니다.
- [PopRouter](contracts/PopRouter.sol)는 상대 라우터를 한 번만 지정하고 원본 예치와 [표현 토큰](contracts/PopWrapped.sol) 발행·소각을 담당합니다. 가스 지원 요청 여부도 메시지에 포함됩니다.
- [ISM](contracts/PinnedMessageIdMultisigIsm.sol)은 출발 도메인, 머클 트리 주소, 검증자 집합과 정족수를 고정합니다. [검증자](lib/proofs.mjs)는 확정된 영수증과 메시지를 대조한 뒤 Hyperlane 체크포인트에 서명합니다.
- [P2P 모드](docs/P2P.md)에서는 각 노드가 자기 키와 SQLite DB를 사용합니다. 등록된 피어끼리 상호 TLS로 서명을 보내며, 재연결 시 정족수에 못 미친 메시지의 서명을 다시 요청합니다. 별도의 공유 디렉터리가 필요 없습니다.
- [인덱서와 릴레이](lib/engine.mjs)는 서명을 모아 증명을 제공하고 [예산 정책](lib/budget.mjs)이 허용할 때만 가스를 냅니다. [웹 앱](web/src/main.js)은 직접 수령 시 사용자의 지갑으로 같은 `Mailbox.process`를 호출합니다.

기반 소스는 [Hyperlane Monorepo 40c2db3](https://github.com/hyperlane-xyz/hyperlane-monorepo/tree/40c2db375ed233c7dc15fee0d4461d94ea211618)입니다. 이 버전은 전용 Mailbox, 라우터와 Node.js 검증자·릴레이를 사용합니다. 공개 Hyperlane 중계망의 자동 지원을 전제하지 않습니다.

## 검증

```sh
npm run build
npm test
npx playwright install chromium
npm run demo -- --port 4181
```

마지막 명령이 실행 중인 동안 다른 터미널의 같은 디렉터리에서 `npm run test:browser`를 실행합니다. 지갑 제공자를 모사하는 브라우저 테스트는 실제 로컬 RPC와 컨트랙트를 사용합니다. 실제 MetaMask 및 OKX Wallet 확장 프로그램과 공개 체인에서의 승인 절차는 별도 검증이 필요합니다.
