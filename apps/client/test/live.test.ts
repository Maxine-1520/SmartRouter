/** 会产生实际费用。必须获得单次授权并配置专用实例、Key、项目和模型，见 docs/LIVE-TEST.md。 */
import { describe, it } from 'vitest';
import { liveEnabled, runLive } from './live-probe';

describe.skipIf(!liveEnabled(process.env))('live gateway', () => {
  it('dispatches once, forces a reconnect, reads back the reply and archives only this session', async () => {
    await runLive(process.env);
  }, 300_000);
});
