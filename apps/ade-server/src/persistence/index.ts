import * as Layer from "effect/Layer";

import * as EventStore from "./EventStore.ts";
import * as Outbox from "./Outbox.ts";
import * as Sqlite from "./Sqlite.ts";

export { EventStore, Outbox, Sqlite };

/** Event store and outbox over an already open `SqlClient`. */
export const layerServices = Layer.mergeAll(EventStore.layer, Outbox.layer);

/** Opens and migrates `<dataDir>/ade.sqlite`, and provides the SQL client, event store and outbox. */
export const layerPersistence = (dataDir: string) =>
  layerServices.pipe(Layer.provideMerge(Sqlite.layerFromDataDir(dataDir)));
