import type { MuxConformanceFixture, MuxConformanceWorld, MuxWriteFailure } from "../conformance.ts";
import { FakeHcCore } from "../herdr-core/fake-core.ts";
import { DogrBackendMux, DOGR_BACKEND_MUX } from "./adapter.ts";

/**
 * Conformance world for `DogrBackendMux` backed by the in-memory core fake.
 * @param fake In-memory core simulator.
 * @returns Conformance world ready for `MUX_READ_ONLY_CHECKS` and `MUX_WORLD_CHECKS`.
 */
export function dogrBackendWorld(fake: FakeHcCore): MuxConformanceWorld {
  return {
    adapter: new DogrBackendMux(fake, "/home/dev"),
    writes: () => fake.writes(),
    failNextWrite: (how: MuxWriteFailure) => {
      fake.nextWrite = how;
    },
    failNextKeys: (how: MuxWriteFailure) => {
      fake.nextKeys = how;
    },
    connection: true,
    reconnect: () => fake.reconnect(),
    restartMux: () => fake.restartMux(),
    renameOutOfBand: (paneId, label) => fake.renameOutOfBand(paneId, label),
    setProgramTitle: (paneId, title) => fake.setProgramTitle(paneId, title),
    changePane: (paneId) => fake.changePane(paneId),
    endPane: (paneId) => fake.endPane(paneId),
    pokeTopologyOutOfBand: () => fake.pokeTopologyOutOfBand(),
    pokeTopology: () => fake.pokeTopology(),
    pokePane: (paneId) => fake.pokePane(paneId),
    close: () => {
      fake.shutdown();
      return Promise.resolve();
    },
  };
}

/** Conformance fixture for `dogr-backend`. */
export const dogrBackendConformanceFixture: MuxConformanceFixture = {
  mux: DOGR_BACKEND_MUX,
  create(): Promise<MuxConformanceWorld> {
    return Promise.resolve(dogrBackendWorld(new FakeHcCore()));
  },
};
