import {
  AbiCoder,
  Contract,
  Interface,
  ZeroAddress,
  getAddress,
  getBytes,
  hexlify,
  isAddress,
  keccak256,
  parseUnits,
  zeroPadValue,
} from 'ethers';

export const ROUTER_ABI = [
  'function send(bool wrapped,address recipient,uint256 amount,bool sponsored) payable returns(bytes32)',
  'function wrappedToken() view returns(address)',
  'function localDomain() view returns(uint32)',
  'function remoteDomain() view returns(uint32)',
  'function peerRouter() view returns(bytes32)',
  'function mailbox() view returns(address)',
  'function merkleHook() view returns(address)',
  'function interchainSecurityModule() view returns(address)',
  'function paused() view returns(bool)',
  'event BridgeTransfer(bytes32 indexed messageId,address indexed sender,address indexed recipient,uint256 amount,bool wrapped,bool sponsored,bytes32 checkpointRoot,uint32 checkpointIndex)',
];
export const TOKEN_ABI = [
  'function balanceOf(address) view returns(uint256)',
  'function allowance(address,address) view returns(uint256)',
  'function approve(address,uint256) returns(bool)',
  'function decimals() view returns(uint8)',
];
export const MAILBOX_ABI = [
  'function process(bytes metadata,bytes message) payable',
  'function delivered(bytes32) view returns(bool)',
  'function processedAt(bytes32) view returns(uint48)',
  'function localDomain() view returns(uint32)',
  'function requiredHook() view returns(address)',
  'event Dispatch(address indexed sender,uint32 indexed destination,bytes32 indexed recipient,bytes message)',
  'event ProcessId(bytes32 indexed messageId)',
];
export const routerInterface = new Interface(ROUTER_ABI);
export const mailboxInterface = new Interface(MAILBOX_ABI);
const hashPattern = /^0x[\da-fA-F]{64}$/;
export const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
export const isHash = (value) =>
  typeof value === 'string' && hashPattern.test(value);
export const sameAddress = (a, b) => getAddress(a) === getAddress(b);

export function parseAmount(text) {
  assert(
    typeof text === 'string' && /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(text),
    '수량은 소수점 18자리 이내의 일반 숫자로 입력하세요.',
  );
  const amount = parseUnits(text, 18);
  assert(
    amount > 0n && amount < 2n ** 256n,
    '0보다 크고 유효한 범위의 수량을 입력하세요.',
  );
  return amount;
}
export function recipientAddress(text) {
  assert(
    isAddress(text) && !sameAddress(text, ZeroAddress),
    '유효한 0x 수령 주소를 입력하세요.',
  );
  return getAddress(text);
}

export function validateConfig(config) {
  assert(
    config &&
      ['local', 'network'].includes(config.mode) &&
      Array.isArray(config.networks) &&
      config.networks.length === 2,
    '지원하는 배포 설정을 찾을 수 없습니다.',
  );
  assert(
    new Set(config.networks.map((n) => n.key)).size === 2 &&
      config.networks.some((n) => n.key === 'pop') &&
      config.networks.some((n) => n.key === 'eth'),
    '두 체인 설정이 필요합니다.',
  );
  for (const n of config.networks) {
    assert(
      typeof n.name === 'string' &&
        Number.isSafeInteger(n.chainId) &&
        n.chainId > 0 &&
        Number.isSafeInteger(n.domain) &&
        n.domain > 0 &&
        n.domain <= 0xffffffff &&
        isHash(n.genesisHash),
      '체인 식별 정보가 올바르지 않습니다.',
    );
    assert(
      ['POP', 'ETH'].includes(n.nativeSymbol) &&
        ['bETH', 'bPOP'].includes(n.wrappedSymbol) &&
        typeof n.sponsorEnabled === 'boolean',
      '자산 또는 릴레이 설정이 올바르지 않습니다.',
    );
    const url = new URL(n.rpcUrl);
    assert(
      !url.username &&
        !url.password &&
        ['http:', 'https:'].includes(url.protocol),
      'RPC 주소가 올바르지 않습니다.',
    );
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    assert(
      url.protocol === 'https:' || local,
      '운영 RPC에는 HTTPS가 필요합니다.',
    );
    if (config.mode === 'local')
      assert(
        local && [31337, 31338].includes(n.chainId),
        '로컬 설정은 개발 체인만 연결할 수 있습니다.',
      );
    for (const key of [
      'router',
      'mailbox',
      'wrapped',
      ...['hook', 'ism'].filter((key) => n[key]),
    ])
      assert(
        n[key] &&
          isAddress(n[key].address) &&
          !sameAddress(n[key].address, ZeroAddress) &&
          isHash(n[key].codeHash),
        '컨트랙트 주소와 코드 해시가 필요합니다.',
      );
  }
  assert(
    config.networks[0].chainId !== config.networks[1].chainId &&
      config.networks[0].domain !== config.networks[1].domain,
    '체인 ID와 도메인이 중복되었습니다.',
  );
  return config;
}

export async function verifyDeployment(provider, network, peer) {
  assert(
    Number((await provider.getNetwork()).chainId) === network.chainId,
    'RPC의 체인 ID가 배포 설정과 다릅니다.',
  );
  assert(
    (await provider.getBlock(0))?.hash?.toLowerCase() ===
      network.genesisHash.toLowerCase(),
    '체인 제네시스가 배포 설정과 다릅니다.',
  );
  for (const key of [
    'router',
    'mailbox',
    'wrapped',
    ...['hook', 'ism'].filter((key) => network[key]),
  ]) {
    const ref = network[key],
      code = await provider.getCode(ref.address);
    assert(
      code !== '0x' &&
        keccak256(code).toLowerCase() === ref.codeHash.toLowerCase(),
      '컨트랙트 코드가 배포 설정과 다릅니다.',
    );
  }
  const router = new Contract(network.router.address, ROUTER_ABI, provider);
  const mailbox = new Contract(network.mailbox.address, MAILBOX_ABI, provider);
  assert(
    Number(await router.localDomain()) === network.domain &&
      Number(await mailbox.localDomain()) === network.domain &&
      Number(await router.remoteDomain()) === peer.domain,
    '브릿지 도메인이 배포 설정과 다릅니다.',
  );
  assert(
    sameAddress(await router.mailbox(), network.mailbox.address) &&
      sameAddress(await router.wrappedToken(), network.wrapped.address) &&
      (await router.peerRouter()).toLowerCase() ===
        zeroPadValue(peer.router.address, 32).toLowerCase(),
    '브릿지 연결 구성이 배포 설정과 다릅니다.',
  );
  if (network.hook)
    assert(
      sameAddress(await router.merkleHook(), network.hook.address) &&
        sameAddress(await mailbox.requiredHook(), network.hook.address),
      'Merkle 체크포인트 연결이 배포 설정과 다릅니다.',
    );
  if (network.ism)
    assert(
      sameAddress(await router.interchainSecurityModule(), network.ism.address),
      '서명 검증 모듈이 배포 설정과 다릅니다.',
    );
  assert(
    Number(
      await new Contract(
        network.wrapped.address,
        TOKEN_ABI,
        provider,
      ).decimals(),
    ) === 18,
    '래핑 토큰의 소수점 설정이 다릅니다.',
  );
  return router;
}

function parseLogs(receipt, address, iface, eventName) {
  const events = [];
  for (const log of receipt.logs) {
    if (!sameAddress(log.address, address)) continue;
    const parsed = iface.parseLog(log);
    if (parsed?.name === eventName) events.push(parsed);
  }
  return events;
}

export function decodeMessage(message) {
  const bytes = getBytes(message);
  assert(
    bytes.length === 269 && bytes[0] === 3,
    '지원하지 않는 Hyperlane 메시지 형식입니다.',
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const body = AbiCoder.defaultAbiCoder().decode(
    ['uint8', 'bool', 'address', 'address', 'uint256', 'bool'],
    bytes.slice(77),
  );
  assert(body[0] === 1n, '지원하지 않는 자산 메시지 버전입니다.');
  return {
    origin: view.getUint32(5),
    sender: hexlify(bytes.slice(9, 41)),
    destination: view.getUint32(41),
    target: hexlify(bytes.slice(45, 77)),
    wrapped: body[1],
    senderAccount: getAddress(body[2]),
    recipient: getAddress(body[3]),
    amount: body[4],
    sponsored: body[5],
  };
}

export function verifyDispatch(receipt, record, source, destination, api) {
  assert(receipt.status === 1, '원본 거래가 성공하지 않았습니다.');
  const events = parseLogs(
    receipt,
    source.router.address,
    routerInterface,
    'BridgeTransfer',
  );
  const dispatches = parseLogs(
    receipt,
    source.mailbox.address,
    mailboxInterface,
    'Dispatch',
  );
  assert(
    events.length === 1 && dispatches.length === 1,
    '원본 브릿지 이벤트를 유일하게 확인할 수 없습니다.',
  );
  const event = events[0].args,
    dispatch = dispatches[0].args;
  const message = dispatch.message,
    messageId = keccak256(message),
    decoded = decodeMessage(message);
  assert(
    event.messageId === messageId &&
      sameAddress(event.sender, record.from) &&
      sameAddress(event.recipient, record.transfer.recipient) &&
      event.amount === BigInt(record.transfer.amount) &&
      event.wrapped === record.transfer.wrapped &&
      event.sponsored === record.transfer.sponsored,
    '원본 브릿지 이벤트가 저장된 요청과 다릅니다.',
  );
  assert(
    sameAddress(dispatch.sender, source.router.address) &&
      Number(dispatch.destination) === destination.domain &&
      dispatch.recipient.toLowerCase() ===
        zeroPadValue(destination.router.address, 32).toLowerCase(),
    '원본 Mailbox 경로가 배포 설정과 다릅니다.',
  );
  assert(
    decoded.origin === source.domain &&
      decoded.destination === destination.domain &&
      decoded.sender.toLowerCase() ===
        zeroPadValue(source.router.address, 32).toLowerCase() &&
      decoded.target.toLowerCase() ===
        zeroPadValue(destination.router.address, 32).toLowerCase(),
    '증명의 체인 또는 컨트랙트가 다릅니다.',
  );
  assert(
    sameAddress(decoded.senderAccount, record.from) &&
      sameAddress(decoded.recipient, record.transfer.recipient) &&
      decoded.amount === BigInt(record.transfer.amount) &&
      decoded.wrapped === record.transfer.wrapped &&
      decoded.sponsored === record.transfer.sponsored,
    '증명의 자산 또는 수령인이 요청과 다릅니다.',
  );
  if (api?.message)
    assert(
      api.message.toLowerCase() === message.toLowerCase() &&
        api.messageId === messageId,
      '서버가 반환한 증명 메시지가 원본 거래와 다릅니다.',
    );
  return { message, messageId };
}

export async function verifyTransaction(provider, record) {
  assert(isHash(record.hash), '확인할 거래 해시가 필요합니다.');
  const transaction = await provider.getTransaction(record.hash);
  assert(
    transaction,
    '이 체인에서 거래를 찾을 수 없습니다. 재전송하기 전에 지갑 거래 내역을 확인하세요.',
  );
  assert(
    sameAddress(transaction.from, record.from) &&
      transaction.to &&
      sameAddress(transaction.to, record.to) &&
      transaction.data.toLowerCase() === record.data.toLowerCase() &&
      transaction.value === BigInt(record.value),
    '거래 해시가 저장된 요청과 일치하지 않습니다.',
  );
  const receipt = await provider.getTransactionReceipt(record.hash);
  if (receipt)
    assert(
      (await provider.getBlock(receipt.blockNumber))?.hash ===
        receipt.blockHash,
      '정규 체인에서 거래를 확인할 수 없습니다.',
    );
  return receipt;
}

export async function verifyDelivery(provider, network, messageId) {
  const mailbox = new Contract(network.mailbox.address, MAILBOX_ABI, provider);
  if (!(await mailbox.delivered(messageId))) return null;
  const block = Number(await mailbox.processedAt(messageId));
  const logs = await mailbox.queryFilter(
    mailbox.filters.ProcessId(messageId),
    block,
    block,
  );
  assert(
    logs.length === 1,
    '목적지 지급 이벤트를 유일하게 확인할 수 없습니다.',
  );
  const log = logs[0],
    receipt = await provider.getTransactionReceipt(log.transactionHash);
  assert(
    receipt?.status === 1 &&
      receipt.blockHash === log.blockHash &&
      (await provider.getBlock(block))?.hash === log.blockHash,
    '목적지 지급의 정규 체인 증거를 확인할 수 없습니다.',
  );
  return log.transactionHash;
}
