import { BrowserProvider, getAddress, toQuantity } from 'ethers';
import { assert, sameAddress, verifyDeployment } from './protocol.js';

// Flags are display hints for older extensions. Only the chosen provider can sign.
function legacyName(provider) {
  if (provider.isOkxWallet || provider.isOKExWallet) return 'OKX Wallet';
  if (provider.isRabby) return 'Rabby Wallet';
  if (provider.isCoinbaseWallet) return 'Coinbase Wallet';
  if (provider.isBraveWallet) return 'Brave Wallet';
  if (provider.isMetaMask) return 'MetaMask';
  return '브라우저 지갑';
}

export function discoverWallets(onChange, browser = window) {
  const entries = new Map();
  const announcements = new Map();
  function add(provider, label, uuid) {
    if (typeof provider?.request !== 'function') return;
    const existing = entries.get(provider);
    if (existing && (!uuid || existing.announced)) return;
    if (uuid && announcements.has(uuid)) return;
    if (uuid) announcements.set(uuid, provider);
    const name = label || legacyName(provider);
    // Do not use a wallet-supplied name or UUID to select the signing object.
    entries.set(provider, {
      id: existing?.id ?? 'wallet-' + entries.size,
      name,
      provider,
      announced: Boolean(uuid),
    });
    const labels = new Map();
    const wallets = Array.from(entries.values(), ({ id, name, provider }) => {
      const count = (labels.get(name) ?? 0) + 1;
      labels.set(name, count);
      return {
        id,
        provider,
        name: count === 1 ? name : name + ' (' + count + ')',
      };
    });
    onChange(wallets);
  }
  const receive = ({ detail }) => {
    const info = detail?.info;
    if (
      typeof info?.uuid !== 'string' ||
      !info.uuid ||
      typeof info.name !== 'string'
    )
      return;
    const name = info.name.trim().slice(0, 64);
    if (name) add(detail.provider, name, info.uuid);
  };
  const scan = () => {
    browser.dispatchEvent(new Event('eip6963:requestProvider'));
    const injected = browser.ethereum;
    if (
      Array.isArray(injected?.providers) &&
      injected.providers.some((p) => typeof p?.request === 'function')
    ) {
      for (const provider of injected.providers) add(provider);
    } else
      add(injected, injected === browser.okxwallet ? 'OKX Wallet' : undefined);
    add(browser.okxwallet, 'OKX Wallet');
  };
  browser.addEventListener('eip6963:announceProvider', receive);
  browser.addEventListener('ethereum#initialized', scan);
  browser.addEventListener('pageshow', scan);
  scan();
  return () => {
    browser.removeEventListener('eip6963:announceProvider', receive);
    browser.removeEventListener('ethereum#initialized', scan);
    browser.removeEventListener('pageshow', scan);
  };
}

export async function connectWallet(raw, request = true) {
  const accounts = await raw.request({
    method: request ? 'eth_requestAccounts' : 'eth_accounts',
  });
  assert(accounts?.[0], '지갑에서 연결할 계정을 선택하세요.');
  return {
    account: getAddress(accounts[0]),
    chainId: Number(BigInt(await raw.request({ method: 'eth_chainId' }))),
  };
}

export async function switchChain(raw, network) {
  const chainId = toQuantity(network.chainId);
  try {
    await raw.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId }],
    });
  } catch (error) {
    if (Number(error?.code) !== 4902) throw error;
    await raw.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: network.name,
          rpcUrls: [network.rpcUrl],
          nativeCurrency: {
            name: network.nativeSymbol,
            symbol: network.nativeSymbol,
            decimals: 18,
          },
        },
      ],
    });
    await raw.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId }],
    });
  }
  return connectWallet(raw, false);
}

export async function verifyWallet(raw, account, network, peer) {
  const current = await connectWallet(raw, false);
  assert(
    sameAddress(current.account, account),
    '지갑 계정이 변경되었습니다. 다시 연결하세요.',
  );
  assert(
    current.chainId === network.chainId,
    `${network.name} 네트워크로 전환하세요.`,
  );
  const provider = new BrowserProvider(raw, undefined, { cacheTimeout: -1 });
  provider.pollingInterval = 500;
  await verifyDeployment(provider, network, peer);
  return provider;
}

export function errorText(error) {
  if (error?.code === 4001 || error?.code === 'ACTION_REJECTED')
    return '지갑에서 요청을 취소했습니다.';
  return error?.shortMessage ?? error?.message ?? '요청을 처리하지 못했습니다.';
}
