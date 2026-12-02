import { loadConfig } from "../config.js";
import { Store } from "../db/index.js";
import { OciImageStore } from "./store.js";
import { mountLayerVolume } from "./layer-volume.js";

// Offline boot prerequisite: does not create networking or listeners. It mounts the layer
// volume exactly as the service does, because that is where the layers it checks live.
// Same environment as the service. Run only while the service is stopped.
const cfg = loadConfig();
const store = new Store(cfg.paths.db);
try {
  await mountLayerVolume(cfg.stateDir, (message) => console.error(message));
  const images = new OciImageStore({ stateDir: cfg.stateDir, auth: cfg.registryAuth, log: (message) => console.error(message) });
  await images.validateAndRepair(store.all().filter((row) => row.tier !== "archived"));
  console.log("OCI image integrity gate passed");
} finally {
  store.close();
}
