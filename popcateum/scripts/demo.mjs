import { fixture } from '../lib/fixture.mjs';
import { run, shutdown } from '../lib/service.mjs';

const signal = shutdown();
const demo = await fixture();
try {
  for (const net of demo.networks)
    console.log(
      net.config.name,
      net.config.chainId,
      net.config.rpcUrl,
      'Gas sponsor',
      await net.relayer.getAddress(),
    );
  console.log(
    'Temporary test networks only. Public Anvil test account',
    await (await demo.networks[0].provider.getSigner(0)).getAddress(),
  );
  await run({ ...demo, signal });
} finally {
  await demo.close();
}
