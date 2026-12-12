import {
  Contract,
  JsonRpcProvider,
  formatEther,
  getAddress,
  toQuantity,
} from 'ethers';
import {
  MAILBOX_ABI,
  TOKEN_ABI,
  assert,
  isHash,
  parseAmount,
  recipientAddress,
  routerInterface,
  sameAddress,
  validateConfig,
  verifyDelivery,
  verifyDeployment,
  verifyDispatch,
  verifyTransaction,
} from './protocol.js';
import {
  connectWallet,
  discoverWallets,
  errorText,
  switchChain,
  verifyWallet,
} from './wallet.js';
import { readRecords, saveRecord, unresolvedRecord } from './store.js';
import './style.css';

const $ = (id) => document.getElementById(id);
const state = {
  config: null,
  wallets: [],
  walletId: '',
  account: '',
  chainId: null,
  busy: false,
  quote: null,
  balance: null,
  records: [],
  storageError: false,
};
const providers = new Map(),
  claimQuotes = new Map();
let walletCleanup = () => {},
  polling = false;
const short = (value) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const source = () =>
  state.config?.networks.find((n) => n.key === $('source').value);
const peer = (network) =>
  state.config.networks.find((n) => n.key !== network.key);
const wallet = () => state.wallets.find((w) => w.id === state.walletId);
const wrapped = () => $('asset').value === 'wrapped';
const inputSymbol = () =>
  wrapped() ? source().wrappedSymbol : source().nativeSymbol;
const outputSymbol = () =>
  wrapped() ? peer(source()).nativeSymbol : peer(source()).wrappedSymbol;
const feeText = (gas, price, symbol) => `${formatEther(gas * price)} ${symbol}`;
const sponsorReasons = {
  disabled: '목적지 릴레이가 꺼져 있습니다.',
  'not-eligible': '운영자 가스 지원 대상이 아닙니다.',
  minimum: '운영자 가스 지원의 최소 금액보다 작습니다.',
  'budget-limit': '릴레이 지원 예산을 소진했습니다.',
  'gas-limit': '설정된 릴레이 가스 한도를 초과했습니다.',
  'gas-price': '현재 가스 가격이 릴레이 지원 한도를 초과했습니다.',
  'sender-limit': '이 계정의 릴레이 지원 한도에 도달했습니다.',
  'low-balance': '릴레이 지갑의 가스 잔액이 부족합니다.',
  'already-attempted': '릴레이의 이전 처리 결과를 확인 중입니다.',
  'relay-error': '릴레이가 처리하지 못했습니다.',
};

function notify(text, type = 'error') {
  $('message').textContent = text;
  $('message').className = `message ${type}`;
  $('message').hidden = !text;
}
function readProvider(network) {
  if (!providers.has(network.key))
    providers.set(
      network.key,
      new JsonRpcProvider(network.rpcUrl, undefined, {
        cacheTimeout: -1,
        batchMaxCount: 1,
      }),
    );
  return providers.get(network.key);
}
function save(record) {
  state.records = saveRecord(record);
  renderHistory();
  renderControls();
}
function currentFingerprint() {
  return JSON.stringify([
    $('source').value,
    $('asset').value,
    $('amount').value,
    $('recipient').value,
    $('delivery-mode').value,
    state.walletId,
    state.account,
    state.chainId,
  ]);
}
function invalidate() {
  state.quote = null;
  renderControls();
  renderCosts();
}
function requestData() {
  const n = source();
  assert(n, '배포 설정을 먼저 확인하세요.');
  return {
    source: n.key,
    destination: peer(n).key,
    amount: parseAmount($('amount').value).toString(),
    recipient: recipientAddress($('recipient').value),
    wrapped: wrapped(),
    sponsored: $('delivery-mode').value === 'sponsored',
  };
}

async function action(callback) {
  if (state.busy) return;
  state.busy = true;
  notify('');
  renderControls();
  try {
    await callback();
  } catch (error) {
    notify(errorText(error));
  } finally {
    state.busy = false;
    renderControls();
    renderHistory();
  }
}
function option(value, text) {
  const element = document.createElement('option');
  element.value = value;
  element.textContent = text;
  return element;
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function updateRoute() {
  if (!source()) return;
  const n = source(),
    target = peer(n),
    asset = $('asset').value;
  $('asset').replaceChildren(
    option('native', n.nativeSymbol),
    option('wrapped', n.wrappedSymbol),
  );
  $('asset').value = asset === 'wrapped' ? 'wrapped' : 'native';
  $('destination-name').textContent = target.name;
  const sponsored = $('delivery-mode').querySelector('[value=sponsored]');
  sponsored.disabled = !target.sponsorEnabled;
  if (!target.sponsorEnabled) $('delivery-mode').value = 'self';
  state.balance = null;
  invalidate();
  if (state.account) loadBalance().catch((error) => notify(errorText(error)));
}
function renderCosts() {
  if (!source()) return;
  $('asset-description').textContent = wrapped()
    ? '표현 자산 소각 후 원본 반환'
    : '원본 자산 잠금 후 표현 자산 발행';
  $('receive-symbol').textContent = `수령 ${outputSymbol()}`;
  $('balance').textContent =
    state.balance === null
      ? '잔액 —'
      : `잔액 ${formatEther(state.balance)} ${inputSymbol()}`;
  const sponsor = $('delivery-mode').value === 'sponsored';
  $('delivery-note').textContent = sponsor
    ? '지원 조건을 충족하면 운영자가 목적지 가스비를 부담합니다. 예산·금액 한도 등으로 거절되면 목적지 가스비를 내고 직접 수령해야 합니다.'
    : `전송 후 ${peer(source()).name}에서 직접 수령합니다. 지갑에 ${peer(source()).nativeSymbol} 가스비가 필요합니다.`;
  $('destination-gas').textContent = sponsor
    ? '지원 승인 시 사용자 0'
    : `증명 준비 후 ${peer(source()).nativeSymbol}로 계산`;
  $('receive-amount').textContent = state.quote
    ? `${formatEther(BigInt(state.quote.transfer.amount))} ${outputSymbol()}`
    : '—';
  $('source-gas-label').textContent = state.quote?.needsApproval
    ? '먼저 필요한 승인 가스비'
    : '출발 체인 가스비';
  $('source-gas').textContent = state.quote
    ? feeText(state.quote.gas, state.quote.gasPrice, source().nativeSymbol)
    : '비용 확인 후 표시';
  $('form-note').textContent = state.quote?.needsApproval
    ? '토큰 사용 승인 후 전송 가스비를 다시 계산합니다. 전송은 별도 버튼으로 실행합니다.'
    : '전송 수량 외에 출발 체인 가스비가 필요합니다. 견적은 60초 동안 유효하며 실제 가스비는 달라질 수 있습니다.';
}
function renderControls() {
  const unavailable =
    !state.config || !state.account || !wallet() || state.storageError;
  const pending = state.records.some((r) =>
    ['awaiting-wallet', 'submitted'].includes(r.status),
  );
  const mismatch = source() && state.chainId !== source().chainId;
  $('connect').textContent = state.account
    ? short(state.account)
    : state.wallets.length === 1
      ? wallet().name + ' 연결'
      : '지갑 연결';
  $('connect').title = state.account
    ? wallet().name + ' · ' + state.account
    : $('connect').textContent;
  $('connect').disabled = state.busy;
  for (const id of [
    'source',
    'asset',
    'amount',
    'recipient',
    'delivery-mode',
    'reverse',
  ])
    $(id).disabled = state.busy || !state.config;
  $('wallet-select').disabled = state.busy;
  $('use-account').disabled = state.busy || !state.account;
  $('switch-source').hidden = !state.account || !mismatch;
  $('switch-source').textContent = source()
    ? `${source().name}로 전환`
    : '네트워크 전환';
  $('switch-source').disabled = state.busy;
  $('quote').disabled = state.busy || unavailable || pending || mismatch;
  $('send').disabled =
    state.busy ||
    unavailable ||
    pending ||
    mismatch ||
    !state.quote ||
    state.quote.needsApproval;
  $('send').textContent = state.busy ? '처리 중…' : '전송하기';
  $('approve').hidden = !state.quote?.needsApproval;
  $('approve').disabled =
    state.busy ||
    unavailable ||
    pending ||
    mismatch ||
    !state.quote?.needsApproval;
  if (source()) $('approve').textContent = `${inputSymbol()} 사용 승인`;
  $('refresh-all').disabled = state.busy || !state.records.length;
  for (const button of document.querySelectorAll(
    '#history button, .lookup button',
  )) {
    button.disabled = state.busy;
  }
}
function resetWallet(message) {
  walletCleanup();
  if (state.account) $('recipient').value = '';
  state.account = '';
  state.chainId = null;
  state.balance = null;
  state.quote = null;
  claimQuotes.clear();
  renderCosts();
  renderControls();
  renderHistory();
  notify(message, 'info');
}

function listenToWallet(raw) {
  walletCleanup();
  let active = true;
  const events = {
    accountsChanged(accounts) {
      if (
        !active ||
        accounts?.[0]?.toLowerCase() === state.account.toLowerCase()
      )
        return;
      resetWallet(
        '지갑 계정이 변경되었습니다. 다시 연결하고 받는 주소를 확인하세요.',
      );
    },
    chainChanged(chainId) {
      if (!active) return;
      const id = Number(chainId);
      state.chainId = Number.isSafeInteger(id) && id > 0 ? id : null;
      claimQuotes.clear();
      invalidate();
      renderHistory();
    },
    disconnect() {
      if (active)
        resetWallet('지갑 연결이 끊겼습니다. 사용하실 지갑을 다시 연결하세요.');
    },
  };
  for (const [name, handler] of Object.entries(events)) raw.on?.(name, handler);
  walletCleanup = () => {
    active = false;
    for (const [name, handler] of Object.entries(events))
      raw.removeListener?.(name, handler);
    walletCleanup = () => {};
  };
}

async function connect() {
  const selected = wallet();
  assert(
    selected,
    state.wallets.length
      ? '연결할 지갑을 먼저 선택하세요.'
      : '이 브라우저에서 EVM 지갑을 찾을 수 없습니다. MetaMask나 OKX Wallet 등 지갑 확장 프로그램이 설치된 브라우저에서 이 주소를 열어 주세요.',
  );
  const current = await connectWallet(selected.provider);
  assert(
    wallet()?.provider === selected.provider,
    '선택한 지갑이 변경되었습니다. 다시 연결하세요.',
  );
  if (state.account && state.account !== current.account) resetWallet('');
  Object.assign(state, current);
  listenToWallet(selected.provider);
  if (!$('recipient').value) $('recipient').value = state.account;
  invalidate();
  await loadBalance();
  renderControls();
}

async function loadBalance() {
  if (!state.config || !state.account) return;
  const n = source(),
    provider = readProvider(n),
    account = state.account,
    isWrapped = wrapped(),
    id = state.walletId;
  await verifyDeployment(provider, n, peer(n));
  const balance = isWrapped
    ? await new Contract(n.wrapped.address, TOKEN_ABI, provider).balanceOf(
        account,
      )
    : await provider.getBalance(account);
  if (
    n !== source() ||
    isWrapped !== wrapped() ||
    account !== state.account ||
    id !== state.walletId
  )
    return;
  state.balance = balance;
  renderCosts();
}
async function changeNetwork(network) {
  const selected = wallet(),
    account = state.account;
  assert(selected && account, '지갑을 연결하세요.');
  const current = await switchChain(selected.provider, network);
  if (
    wallet()?.provider !== selected.provider ||
    state.account !== account ||
    current.account !== account
  ) {
    resetWallet('지갑 계정이 바뀌었습니다. 다시 연결하세요.');
    throw new Error('지갑 계정이 바뀌었습니다. 다시 연결하세요.');
  }
  assert(
    current.chainId === network.chainId,
    '지갑에서 네트워크 전환을 확인하세요.',
  );
  state.chainId = current.chainId;
}
async function walletProvider(network) {
  assert(wallet() && state.account, '지갑을 먼저 연결하세요.');
  return verifyWallet(wallet().provider, state.account, network, peer(network));
}

async function calculateQuote() {
  const fingerprint = currentFingerprint(),
    transfer = requestData(),
    n = source(),
    target = peer(n),
    account = state.account;
  assert(!unresolvedRecord(), '미확인 거래를 먼저 확인하세요.');
  const provider = await walletProvider(n),
    router = await verifyDeployment(provider, n, target);
  const remote = await verifyDeployment(readProvider(target), target, n);
  assert(
    !(await router.paused()) && !(await remote.paused()),
    '브릿지가 일시 정지되어 있습니다.',
  );
  if (transfer.sponsored)
    assert(target.sponsorEnabled, '목적지 릴레이 지원이 중지되어 있습니다.');
  const token = new Contract(n.wrapped.address, TOKEN_ABI, provider),
    amount = BigInt(transfer.amount);
  const balance = transfer.wrapped
    ? await token.balanceOf(account)
    : await provider.getBalance(account);
  assert(balance >= amount, '전송할 자산의 잔액이 부족합니다.');
  const needsApproval =
    transfer.wrapped &&
    (await token.allowance(account, n.router.address)) < amount;
  const tx = needsApproval
    ? await token.approve.populateTransaction(n.router.address, amount)
    : await router.send.populateTransaction(
        transfer.wrapped,
        transfer.recipient,
        amount,
        transfer.sponsored,
        { value: transfer.wrapped ? 0n : amount },
      );
  const gas =
    ((await provider.estimateGas({ ...tx, from: account })) * 12n) / 10n;
  const fees = await provider.getFeeData(),
    gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
  assert(gasPrice !== null, '가스 가격을 확인할 수 없습니다.');
  assert(
    (await provider.getBalance(account)) >=
      (transfer.wrapped ? 0n : amount) + gas * gasPrice,
    `${n.nativeSymbol} 가스비 잔액이 부족합니다.`,
  );
  assert(
    fingerprint === currentFingerprint(),
    '지갑 또는 입력이 변경되었습니다. 비용을 다시 확인하세요.',
  );
  state.balance = balance;
  state.quote = {
    transfer,
    needsApproval,
    tx,
    gas,
    gasPrice,
    at: Date.now(),
    fingerprint,
    account,
  };
  renderCosts();
  renderControls();
}

async function submit(network, kind, tx, extra = {}) {
  assert(
    navigator.locks,
    '거래 잠금을 사용할 수 없습니다. HTTPS 또는 localhost에서 여세요.',
  );
  return navigator.locks.request('popbridge-wallet-submit', async () => {
    assert(
      !unresolvedRecord(),
      '미확인 거래가 있습니다. 먼저 내역에서 확인하세요.',
    );
    const selected = wallet(),
      account = state.account,
      provider = await walletProvider(network),
      request = { ...tx, from: account };
    const gas = ((await provider.estimateGas(request)) * 12n) / 10n;
    await provider.call(request);
    await walletProvider(network);
    assert(
      wallet()?.provider === selected.provider &&
        state.account === account &&
        state.chainId === network.chainId,
      '지갑 또는 네트워크가 변경되었습니다. 연결을 확인하세요.',
    );
    let record = {
      id: crypto.randomUUID(),
      kind,
      network: network.key,
      chainId: network.chainId,
      genesisHash: network.genesisHash,
      from: account,
      to: String(tx.to),
      data: String(tx.data ?? '0x'),
      value: String(tx.value ?? 0n),
      created: Date.now(),
      status: 'awaiting-wallet',
      ...extra,
    };
    save(record);
    try {
      const hash = await selected.provider.request({
        method: 'eth_sendTransaction',
        params: [
          {
            from: account,
            to: record.to,
            data: record.data,
            value: toQuantity(record.value),
            gas: toQuantity(gas),
            chainId: toQuantity(network.chainId),
          },
        ],
      });
      assert(
        isHash(hash),
        '지갑이 유효한 거래 해시를 반환하지 않았습니다. 지갑 내역을 확인하세요.',
      );
      record = { ...record, hash, status: 'submitted' };
      save(record);
    } catch (error) {
      if (error?.code === 4001 || error?.code === 'ACTION_REJECTED') {
        record = { ...record, status: 'rejected' };
        save(record);
      }
      throw error;
    }
    const receipt = await provider.waitForTransaction(record.hash, 1, 45000);
    assert(
      receipt,
      '거래가 아직 확인되지 않았습니다. 거래 내역에서 상태를 확인하세요.',
    );
    const checked = await verifyTransaction(readProvider(network), record);
    assert(checked, '정규 체인에서 거래를 확인할 수 없습니다.');
    record = {
      ...record,
      status: checked.status === 1 ? 'confirmed' : 'failed',
    };
    save(record);
    assert(
      checked.status === 1,
      '거래가 실패했습니다. 전송 내역과 자산 잔액을 확인하세요.',
    );
    return record;
  });
}
function requireQuote() {
  const quote = state.quote;
  assert(
    quote &&
      quote.fingerprint === currentFingerprint() &&
      Date.now() - quote.at <= 60000,
    '입력 또는 지갑 상태가 변경되었거나 견적이 만료되었습니다. 비용을 다시 확인하세요.',
  );
  return quote;
}
async function approve() {
  const quote = requireQuote();
  assert(quote.needsApproval, '토큰 사용 승인이 필요하지 않습니다.');
  await submit(source(), 'approve', quote.tx, { asset: inputSymbol() });
  await calculateQuote();
  notify(
    '토큰 사용 승인이 확인되었습니다. 새로 계산한 전송 비용을 확인하세요.',
    'success',
  );
}
async function send() {
  const quote = requireQuote();
  assert(!quote.needsApproval, '먼저 토큰 사용을 승인하세요.');
  const record = await submit(source(), 'send', quote.tx, {
    transfer: quote.transfer,
    asset: inputSymbol(),
    output: outputSymbol(),
  });
  state.quote = null;
  renderCosts();
  await refresh(record);
  notify(
    '원본 체인 전송을 확인했습니다. 목적지 지급 상태를 전송 내역에서 확인하세요.',
    'success',
  );
  await loadBalance();
}

async function apiTransfer(record) {
  const response = await fetch(
    `/api/transfers/${encodeURIComponent(record.network)}/${encodeURIComponent(record.hash)}`,
    { cache: 'no-store' },
  );
  const result = await response.json();
  assert(response.ok, result.error ?? '전송 증명을 조회할 수 없습니다.');
  assert(
    ['pending', 'ready', 'submitting', 'delivered'].includes(result.status),
    '서버의 전송 상태 형식이 올바르지 않습니다.',
  );
  assert(
    result.source === record.network &&
      isHash(result.transactionHash) &&
      result.transactionHash.toLowerCase() === record.hash.toLowerCase(),
    '서버가 다른 원본 거래를 반환했습니다.',
  );
  return result;
}
async function inspectTransfer(record) {
  const n = state.config.networks.find((v) => v.key === record.network);
  assert(n, '원본 네트워크 설정이 없습니다.');
  assert(
    record.chainId === n.chainId &&
      record.genesisHash?.toLowerCase() === n.genesisHash.toLowerCase(),
    '이 거래는 다른 네트워크 배포의 기록입니다. 원래 배포 설정에서 확인하세요.',
  );
  const target = peer(n),
    provider = readProvider(n);
  await verifyDeployment(provider, n, target);
  const receipt = await verifyTransaction(provider, record);
  if (!receipt) return { record: { ...record, status: 'submitted' } };
  if (receipt.status !== 1) return { record: { ...record, status: 'failed' } };
  if (record.kind !== 'send')
    return { record: { ...record, status: 'confirmed' } };
  const api = await apiTransfer(record),
    dispatch = verifyDispatch(receipt, record, n, target, api);
  const targetProvider = readProvider(target);
  await verifyDeployment(targetProvider, target, n);
  const deliveryHash = await verifyDelivery(
    targetProvider,
    target,
    dispatch.messageId,
  );
  const updated = {
    ...record,
    status: 'confirmed',
    messageId: dispatch.messageId,
    apiStatus: api.status,
    deliveryHash: deliveryHash ?? undefined,
    sponsorReason: api.sponsorReason,
    relayHash: api.relayHash,
    ready: !deliveryHash && typeof api.metadata === 'string',
    lastError: undefined,
  };
  return { record: updated, api, dispatch, source: n, target };
}
async function refresh(record) {
  if (!record.hash) return;
  const result = await inspectTransfer(record);
  save(result.record);
  return result;
}
async function refreshAll() {
  for (const record of state.records)
    if (record.hash && record.status !== 'rejected') await refresh(record);
}

async function prepareClaim(record) {
  assert(state.account && wallet(), '지갑을 먼저 연결하세요.');
  const result = await refresh(record);
  assert(result, '원본 거래를 먼저 확인하세요.');
  if (result.record.deliveryHash) {
    notify('목적지 지급이 이미 완료되었습니다.', 'success');
    return;
  }
  assert(
    result.api?.status !== 'submitting',
    '릴레이 거래가 제출되어 있습니다. 결과를 확인한 뒤 직접 수령을 진행하세요.',
  );
  assert(
    result.api?.metadata && result.dispatch,
    '서명 증명이 아직 준비되지 않았습니다. 원본 확정과 검증자 서명을 기다려 주세요.',
  );
  assert(
    /^0x(?:[\da-fA-F]{2})+$/.test(result.api.metadata) &&
      result.api.metadata.length <= 131074,
    '서명 증명 형식이 올바르지 않습니다.',
  );
  const target = result.target,
    account = state.account;
  if (state.chainId !== target.chainId) await changeNetwork(target);
  assert(
    sameAddress(state.account, account),
    '전환 중 지갑 계정이 변경되었습니다. 다시 준비하세요.',
  );
  const provider = await walletProvider(target),
    mailbox = new Contract(target.mailbox.address, MAILBOX_ABI, provider);
  if (await mailbox.delivered(result.dispatch.messageId)) {
    await refresh(record);
    notify('목적지 지급이 이미 완료되었습니다.', 'success');
    return;
  }
  const tx = await mailbox.process.populateTransaction(
    result.api.metadata,
    result.dispatch.message,
    { value: 0 },
  );
  const gas =
      ((await provider.estimateGas({ ...tx, from: account })) * 12n) / 10n,
    fees = await provider.getFeeData(),
    gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
  assert(gasPrice !== null, '목적지 가스 가격을 확인할 수 없습니다.');
  assert(
    (await provider.getBalance(account)) >= gas * gasPrice,
    `${target.nativeSymbol} 가스비 잔액이 부족합니다.`,
  );
  claimQuotes.set(record.id, {
    tx,
    gas,
    gasPrice,
    network: target.key,
    account,
    at: Date.now(),
    messageId: result.dispatch.messageId,
    metadata: result.api.metadata,
  });
  notify(
    `목적지 가스비 ${feeText(gas, gasPrice, target.nativeSymbol)}를 확인하고 직접 수령 서명을 진행하세요.`,
    'info',
  );
  renderHistory();
  renderControls();
}
async function claim(record) {
  const quote = claimQuotes.get(record.id);
  assert(
    quote &&
      Date.now() - quote.at <= 60000 &&
      sameAddress(quote.account, state.account),
    '목적지 가스비를 다시 확인하세요.',
  );
  const result = await refresh(record);
  assert(
    result?.dispatch && result.dispatch.messageId === quote.messageId,
    '원본 메시지를 재검증할 수 없습니다.',
  );
  if (result.record.deliveryHash) {
    claimQuotes.delete(record.id);
    notify(
      '릴레이가 목적지 지급을 완료했습니다. 추가 거래가 필요하지 않습니다.',
      'success',
    );
    return;
  }
  assert(
    result.api?.status !== 'submitting',
    '릴레이 거래가 제출되어 있습니다. 중복 수령 거래를 보내지 않고 상태를 먼저 확인합니다.',
  );
  const target = state.config.networks.find((n) => n.key === quote.network);
  await walletProvider(target);
  await submit(target, 'claim', quote.tx, {
    parentId: record.id,
    asset: record.output,
  });
  claimQuotes.delete(record.id);
  await refresh(record);
  notify('목적지 지급을 확인했습니다.', 'success');
}
async function recover(record, hash) {
  assert(isHash(hash), '지갑 거래 내역의 0x 거래 해시를 입력하세요.');
  const updated = { ...record, hash };
  const result = await inspectTransfer(updated);
  save(result.record);
  notify('거래 해시를 원본 요청과 대조하고 상태를 복구했습니다.', 'success');
}

function renderHistory() {
  const container = $('history');
  if (!state.records.length) return;
  container.replaceChildren();
  for (const record of state.records) {
    const item = element('article', undefined, 'record');
    item.dataset.transferId = record.hash ?? record.id;
    const heading = element('div', undefined, 'record-heading'),
      title =
        record.kind === 'send'
          ? `${formatEther(BigInt(record.transfer.amount))} ${record.asset}`
          : record.kind === 'approve'
            ? `${record.asset} 사용 승인`
            : `${record.asset} 직접 수령`;
    heading.append(element('strong', title));
    const labels = {
      'awaiting-wallet': '지갑 응답 미확인',
      submitted: '원본 거래 확인 중',
      confirmed:
        record.kind === 'send'
          ? record.apiStatus === 'submitting'
            ? '릴레이 거래 확인 중'
            : '목적지 지급 대기'
          : '거래 확인',
      failed: '거래 실패',
      rejected: '서명 취소',
    };
    const finalized =
      record.deliveryHash &&
      (state.config.mode === 'local' || record.apiStatus === 'delivered');
    const status = element(
      'span',
      finalized
        ? '지급 완료'
        : record.deliveryHash
          ? '지급 거래 포함 · 최종 확정 대기'
          : labels[record.status],
      `record-status ${finalized ? 'delivered' : record.status}`,
    );
    status.dataset.testid = 'transfer-status';
    heading.append(status);
    item.append(
      heading,
      element('time', new Date(record.created).toLocaleString('ko-KR')),
    );
    if (record.transfer) {
      const a = state.config.networks.find(
          (n) => n.key === record.transfer.source,
        ),
        b = state.config.networks.find(
          (n) => n.key === record.transfer.destination,
        );
      item.append(
        element(
          'p',
          `${a.name} → ${b.name} · 수령 ${record.output}`,
          'record-route',
        ),
        element(
          'p',
          `수령 주소 ${record.transfer.recipient}`,
          'record-address',
        ),
      );
    }
    if (record.hash) item.append(element('code', record.hash));
    if (record.deliveryHash)
      item.append(
        element('p', '목적지 지급 거래', 'record-address'),
        element('code', record.deliveryHash),
      );
    if (record.apiStatus === 'submitting' && !record.deliveryHash) {
      item.append(
        element(
          'p',
          '릴레이가 목적지 거래를 제출했습니다. 결과 확인 전에는 직접 수령을 중복 제출하지 않습니다.',
          'record-note',
        ),
      );
      if (isHash(record.relayHash))
        item.append(element('code', record.relayHash));
    }
    if (record.sponsorReason && !record.deliveryHash)
      item.append(
        element(
          'p',
          `${sponsorReasons[record.sponsorReason] ?? '릴레이 처리 상태를 확인해야 합니다.'} 증명이 준비되면 직접 수령할 수 있습니다.`,
          'record-note',
        ),
      );
    if (record.lastError)
      item.append(
        element('p', `확인 보류: ${record.lastError}`, 'record-note'),
      );
    if (record.status === 'awaiting-wallet') {
      item.append(
        element(
          'p',
          '지갑에서 거래가 전송되었을 수 있습니다. 재전송하지 말고 지갑 활동 내역의 해시로 확인하세요.',
          'pending-warning',
        ),
      );
      const input = element('input');
      input.placeholder = '지갑에서 확인한 0x 거래 해시';
      input.dataset.recovery = record.id;
      input.setAttribute('aria-label', '복구할 거래 해시');
      item.append(input);
    }
    const actions = element('div', undefined, 'record-actions');
    const add = (text, name, callback, primary = false) => {
      const button = element('button', text, primary ? 'primary' : 'secondary');
      button.dataset.action = name;
      button.disabled = state.busy;
      button.addEventListener('click', () => action(callback));
      actions.append(button);
    };
    if (record.status === 'awaiting-wallet')
      add('거래 해시로 복구', 'recover', () =>
        recover(record, item.querySelector('input').value.trim()),
      );
    else if (record.hash) add('상태 확인', 'status', () => refresh(record));
    const quote = claimQuotes.get(record.id);
    if (
      record.kind === 'send' &&
      record.status === 'confirmed' &&
      !record.deliveryHash &&
      record.ready &&
      record.apiStatus !== 'submitting'
    ) {
      if (quote) {
        const target = state.config.networks.find(
          (n) => n.key === quote.network,
        );
        item.append(
          element(
            'p',
            `목적지 예상 가스비 ${feeText(quote.gas, quote.gasPrice, target.nativeSymbol)} · 결제 지갑 ${short(quote.account)}. 수령 자산의 금액과 주소는 원본 요청을 유지합니다.`,
            'claim-cost',
          ),
        );
        add('직접 수령 서명', 'self-claim', () => claim(record), true);
      } else
        add(
          '목적지 가스비 확인',
          'prepare-claim',
          () => prepareClaim(record),
          true,
        );
    }
    item.append(actions);
    container.append(item);
  }
}

async function lookup() {
  const key = $('lookup-source').value,
    hash = $('lookup-hash').value.trim();
  assert(isHash(hash), '원본 전송 거래 해시를 입력하세요.');
  const existing = state.records.find(
    (r) => r.hash?.toLowerCase() === hash.toLowerCase(),
  );
  if (existing) {
    await refresh(existing);
    return;
  }
  const n = state.config.networks.find((v) => v.key === key),
    provider = readProvider(n);
  await verifyDeployment(provider, n, peer(n));
  const tx = await provider.getTransaction(hash);
  assert(
    tx && tx.to && sameAddress(tx.to, n.router.address),
    '선택한 체인의 브릿지 전송 거래가 아닙니다.',
  );
  const parsed = routerInterface.parseTransaction(tx);
  assert(parsed?.name === 'send', '브릿지 send 거래가 아닙니다.');
  const [isWrapped, recipient, amount, sponsored] = parsed.args;
  assert(
    tx.value === (isWrapped ? 0n : amount),
    '전송 거래의 금액이 컨트랙트 호출과 다릅니다.',
  );
  const record = {
    id: crypto.randomUUID(),
    kind: 'send',
    network: key,
    chainId: n.chainId,
    genesisHash: n.genesisHash,
    from: tx.from,
    to: tx.to,
    data: tx.data,
    value: tx.value.toString(),
    hash,
    created: Date.now(),
    status: 'submitted',
    asset: isWrapped ? n.wrappedSymbol : n.nativeSymbol,
    output: isWrapped ? peer(n).nativeSymbol : peer(n).wrappedSymbol,
    transfer: {
      source: key,
      destination: peer(n).key,
      wrapped: isWrapped,
      recipient: getAddress(recipient),
      amount: amount.toString(),
      sponsored,
    },
  };
  const result = await inspectTransfer(record);
  save(result.record);
  notify('원본 전송 기록을 가져왔습니다.', 'success');
}
function addLookup() {
  const details = element('details', undefined, 'lookup');
  details.append(element('summary', '다른 전송 거래 조회'));
  const label = element('label', '원본 네트워크'),
    select = element('select');
  select.id = 'lookup-source';
  for (const n of state.config.networks) select.append(option(n.key, n.name));
  label.append(select);
  const hashLabel = element('label', '원본 거래 해시'),
    input = element('input');
  input.id = 'lookup-hash';
  input.placeholder = '0x…';
  hashLabel.append(input);
  const button = element('button', '거래 가져오기', 'secondary');
  button.dataset.testid = 'lookup-button';
  button.addEventListener('click', () => action(lookup));
  details.append(label, hashLabel, button);
  $('history').after(details);
}

$('connect').addEventListener('click', () => action(() => connect()));
$('wallet-select').addEventListener('change', () => {
  $('wallet-select').dataset.chosen = 'true';
  state.walletId = $('wallet-select').value;
  resetWallet('');
});
$('source').addEventListener('change', updateRoute);
$('reverse').addEventListener('click', () => {
  $('source').value = peer(source()).key;
  updateRoute();
});
$('asset').addEventListener('change', () => {
  state.balance = null;
  invalidate();
  if (state.account) void action(loadBalance);
});
for (const id of ['amount', 'recipient', 'delivery-mode'])
  $(id).addEventListener('input', invalidate);
$('use-account').addEventListener('click', () => {
  $('recipient').value = state.account;
  invalidate();
});
$('quote').addEventListener('click', () => action(calculateQuote));
$('approve').addEventListener('click', () => action(approve));
$('send').addEventListener('click', () => action(send));
$('switch-source').addEventListener('click', () =>
  action(async () => {
    await changeNetwork(source());
    invalidate();
    await loadBalance();
    notify('출발 네트워크로 전환했습니다.', 'success');
  }),
);
$('refresh-all').addEventListener('click', () => action(refreshAll));
window.addEventListener('storage', () => {
  try {
    state.records = readRecords();
    renderHistory();
    renderControls();
  } catch (error) {
    state.storageError = true;
    notify(errorText(error));
    renderControls();
  }
});
discoverWallets((wallets) => {
  state.wallets = wallets;
  const multiple = wallets.length > 1;
  const picker = $('wallet-select');
  const choices = wallets.map((w) => option(w.id, w.name));
  if (multiple) {
    const placeholder = option('', '지갑 선택');
    placeholder.disabled = true;
    choices.unshift(placeholder);
  }
  picker.replaceChildren(...choices);
  picker.hidden = !multiple;
  if (!multiple) state.walletId = wallets[0].id;
  else if (!state.account && !state.busy && !picker.dataset.chosen)
    state.walletId = '';
  picker.value = state.walletId;
  renderControls();
});

async function boot() {
  const response = await fetch('/api/config', { cache: 'no-store' });
  assert(response.ok, '브릿지 배포 설정을 불러오지 못했습니다.');
  state.config = validateConfig(await response.json());
  state.records = readRecords();
  for (const n of state.config.networks)
    $('source').append(option(n.key, n.name));
  $('source').value = 'pop';
  $('mode-tag').textContent =
    state.config.mode === 'local' ? 'LOCAL REHEARSAL' : 'NETWORK';
  $('environment').textContent =
    state.config.mode === 'local'
      ? '로컬 리허설 · 테스트 자산만 사용합니다. 실제 Popcateum 또는 Ethereum 자산이 아닙니다.'
      : '운영 네트워크 · 실제 자산이 이동합니다. 지갑의 체인, 수령 주소, 금액을 확인하세요.';
  $('environment').className = `environment ${state.config.mode}`;
  $('footer-network').textContent = state.config.networks
    .map((n) => `${n.name} · ${n.chainId}`)
    .join(' / ');
  updateRoute();
  renderHistory();
  addLookup();
  renderControls();
}
boot().catch((error) => {
  state.config = null;
  state.storageError = true;
  $('environment').textContent =
    '브릿지 설정을 확인할 수 없어 전송을 차단했습니다.';
  notify(errorText(error));
  renderControls();
});
setInterval(async () => {
  if (polling || state.busy || !state.config || state.storageError) return;
  const rows = state.records
    .filter(
      (r) =>
        r.hash &&
        ((r.kind === 'send' &&
          (!r.deliveryHash ||
            (state.config.mode !== 'local' && r.apiStatus !== 'delivered')) &&
          !['failed', 'rejected'].includes(r.status)) ||
          r.status === 'submitted'),
    )
    .slice(0, 5);
  if (!rows.length) return;
  polling = true;
  try {
    for (const record of rows) {
      try {
        await refresh(record);
      } catch (error) {
        save({ ...record, lastError: errorText(error) });
      }
    }
  } finally {
    polling = false;
  }
}, 5000);
