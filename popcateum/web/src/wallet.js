import { BrowserProvider, getAddress, toQuantity } from 'ethers';
import { assert, sameAddress, verifyDeployment } from './protocol.js';

export function discoverWallets(onChange) {
  const wallets = [];
  const add = (wallet) => {
    if (
      wallet?.provider?.request &&
      !wallets.some((w) => w.provider === wallet.provider)
    ) {
      wallets.push(wallet);
      onChange([...wallets]);
    }
  };
  const receive = (event) => {
    const detail = event.detail;
    if (detail?.info?.uuid && detail.info.name)
      add({
        id: detail.info.uuid,
        name: detail.info.name,
        provider: detail.provider,
      });
  };
  window.addEventListener('eip6963:announceProvider', receive);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  if (window.okxwallet)
    add({ id: 'okx', name: 'OKX Wallet', provider: window.okxwallet });
  if (window.ethereum)
    add({
      id: 'browser',
      name: window.ethereum.isOkxWallet ? 'OKX Wallet' : '브라우저 지갑',
      provider: window.ethereum,
    });
  return () => window.removeEventListener('eip6963:announceProvider', receive);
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
