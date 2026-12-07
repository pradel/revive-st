import {
  type Preset,
  Speaker,
  type SpeakerGroup,
  type SpeakerState,
} from "bose-api-speaker-client";
import { describe, expect, it } from "vite-plus/test";

import type { KnownSpeaker } from "../lib/known-speakers";
import type { SpeakerRadio } from "../lib/speaker-radio";
import type { SpeakerLinkEvents, SpeakerRegistryDeps } from "./ports";
import { createSpeakerRegistry } from "./registry";

const OUR_SERVER = "https://api.revivest.app";
const ACCOUNT = "6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b";

const radioVia = (
  name: string,
  overrides: Partial<SpeakerRadio> = {},
): SpeakerRadio => ({
  server: { kind: "soundcork", name, setup: "warn" },
  margeURL: "http://192.168.1.10:8000/marge",
  paired: true,
  sources: { radioBrowser: true, customStations: true },
  ...overrides,
});

/** How the screens see a `radioVia(name)`. */
const shownVia = (name: string) => ({
  kind: "ready",
  serverName: name,
  through: name,
});

const PRESETS: Preset[] = [
  {
    id: 1,
    contentItem: {
      source: "RADIO_BROWSER",
      type: "stationurl",
      location: "/stations/byuuid/9610c454-0601-11e8-ae97-52543be04c81",
      sourceAccount: "",
      isPresetable: true,
      itemName: "Dance Wave!",
      containerArt: "",
    },
  },
];

/** A speaker on the fake network, answering at `host`. */
interface FakeSpeaker {
  deviceID: string;
  name: string;
  answers: boolean;
  margeURL: string;
  account: string;
  /** What the radio check returns; it fails without one. */
  radio?: SpeakerRadio;
  presets?: Preset[];
  /** Its live connection (port 8080) is down. */
  socketDown?: boolean;
  /** What its `/getGroup` says; unread when absent. */
  group?: SpeakerGroup | null;
  events?: SpeakerLinkEvents;
}

const KITCHEN: KnownSpeaker = {
  deviceID: "A0F6FD000001",
  name: "Kitchen",
  type: "SoundTouch 10",
  host: "192.168.1.30",
  port: 8090,
  radio: radioVia("soundcork"),
};

function world({ stored = [] }: { stored?: KnownSpeaker[] } = {}) {
  const network = new Map<string, FakeSpeaker>();
  const saved: KnownSpeaker[][] = [];
  const synced: { accountId: string; deviceID: string }[] = [];
  let found: ((host: string, port: number) => void) | undefined;
  let ourServer = OUR_SERVER;

  const state = (speaker: FakeSpeaker): SpeakerState => ({
    volume: 20,
    isMuted: false,
    connectionState: speaker.socketDown ? "disconnected" : "connected",
    powerState: "on",
    name: speaker.name,
    type: "SoundTouch 10",
    presets: speaker.presets,
    margeURL: speaker.margeURL,
    margeAccountUUID: speaker.account,
    group: speaker.group,
  });

  /** While set, radio checks wait here until a test lets them answer. */
  let heldChecks: (() => void)[] | undefined;

  const deps: SpeakerRegistryDeps = {
    speaker: {
      info: async (host) => {
        const speaker = network.get(host);
        return Promise.resolve(
          speaker?.answers
            ? {
                deviceID: speaker.deviceID,
                name: speaker.name,
                type: "SoundTouch 10",
                margeURL: speaker.margeURL,
                margeAccountUUID: speaker.account,
              }
            : undefined,
        );
      },
      radio: async ({ host }) => {
        const radio = network.get(host)?.radio;
        const held = heldChecks;
        if (held) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
          });
        }
        if (!radio) {
          throw new Error("no answer");
        }
        return radio;
      },
      link: (host, port, deviceID, events) => {
        const speaker = network.get(host);
        if (speaker) {
          speaker.events = events;
        }
        return {
          host,
          port,
          client: new Speaker({ ip: host, port, deviceID }),
          open: async () => Promise.resolve(state(speaker!)),
          isConnected: () => true,
          refresh: async () => Promise.resolve(),
          reconnect: () => undefined,
          close: () => undefined,
        };
      },
    },
    scanner: {
      start: (onFound) => {
        found = onFound;
        return () => {
          found = undefined;
        };
      },
    },
    storage: {
      load: async () => Promise.resolve(stored),
      save: async (list) => {
        saved.push([...list]);
        return Promise.resolve();
      },
    },
    ourServer: {
      url: () => ourServer,
      syncPresets: async (accountId, deviceID) => {
        synced.push({ accountId, deviceID });
        return Promise.resolve();
      },
    },
    later: () => () => undefined,
    log: { warn: () => undefined },
  };

  const registry = createSpeakerRegistry(deps);
  return {
    registry,
    network,
    saved,
    synced,
    /** The user picks another server in Settings. */
    setOurServer: (url: string) => {
      ourServer = url;
    },
    /** Radio checks from now on wait until `answerHeldChecks`. */
    holdChecks: () => {
      heldChecks = [];
    },
    /**
     * Lets the held radio checks answer, newest first so a stale one lands
     * last, and stops holding new ones.
     */
    answerHeldChecks: () => {
      const held = heldChecks ?? [];
      heldChecks = undefined;
      for (const resolve of held.toReversed()) {
        resolve();
      }
    },
    /** The speaker at `host` sends its state, as it does after any change. */
    report: (host: string) => {
      const speaker = network.get(host);
      speaker?.events?.onState(state(speaker));
    },
    /** The speakers as the screens see them. */
    listed: () => registry.getSnapshot().listed,
    scanning: () => registry.getSnapshot().scan,
    /** The scan finds a speaker at `host`. */
    find: (host: string) => {
      found?.(host, 8090);
    },
    /** Lets every pending request answer: the fakes all answer at once. */
    settle: async () => {
      for (let round = 0; round < 50; round += 1) {
        await Promise.resolve();
      }
    },
  };
}

const onNetwork = (overrides: Partial<FakeSpeaker> = {}): FakeSpeaker => ({
  deviceID: KITCHEN.deviceID,
  name: "Kitchen",
  answers: true,
  margeURL: "http://192.168.1.10:8000/marge",
  account: "1234567",
  radio: radioVia("soundcork"),
  ...overrides,
});

describe("speaker registry", () => {
  it("lists remembered speakers at once, with their last radio, before reaching any", async () => {
    const { registry, listed } = world({ stored: [KITCHEN] });
    await registry.restore();

    expect(registry.getSnapshot().restored).toBe(true);
    expect(listed()).toMatchObject([
      {
        deviceID: KITCHEN.deviceID,
        status: "connecting",
        radio: shownVia("soundcork"),
      },
    ]);
  });

  it("shows a reached speaker online with its radio checked again, and remembers it", async () => {
    const { registry, network, listed, saved, settle } = world({
      stored: [KITCHEN],
    });
    const fresh = radioVia("AfterTouch");
    network.set(KITCHEN.host, onNetwork({ radio: fresh }));
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { status: "online", volume: 20, radio: shownVia("AfterTouch") },
    ]);
    expect(saved.at(-1)).toEqual([{ ...KITCHEN, radio: fresh }]);
  });

  it("shows a remembered speaker that doesn't answer offline, keeping its last radio", async () => {
    const { registry, listed, settle } = world({ stored: [KITCHEN] });
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { status: "offline", radio: shownVia("soundcork") },
    ]);
  });

  it("doesn't take another device at a remembered speaker's address for it", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    network.set(KITCHEN.host, onNetwork({ deviceID: "B0F6FD000002" }));
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: KITCHEN.deviceID, status: "offline" },
    ]);
  });

  it("lists a speaker the scan finds, with its radio", async () => {
    const { registry, network, listed, find, settle } = world();
    network.set("192.168.1.31", onNetwork());
    await registry.restore();

    registry.rescan();
    find("192.168.1.31");
    await settle();

    expect(listed()).toMatchObject([
      {
        deviceID: KITCHEN.deviceID,
        host: "192.168.1.31",
        status: "online",
        radio: shownVia("soundcork"),
      },
    ]);
  });

  it("lists speakers by name, not in the order they were found", async () => {
    const office = { ...KITCHEN, name: "Office" };
    const { registry, network, listed, find, settle } = world({
      stored: [office],
    });
    network.set(
      "192.168.1.31",
      onNetwork({ deviceID: "B0F6FD000002", name: "Bedroom" }),
    );
    await registry.restore();

    registry.rescan();
    find("192.168.1.31");
    await settle();

    expect(listed().map((speaker) => speaker.name)).toEqual([
      "Bedroom",
      "Office",
    ]);
  });

  it("keeps the last radio when a check isn't answered", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    network.set(KITCHEN.host, onNetwork({ radio: undefined }));
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { status: "online", radio: shownVia("soundcork") },
    ]);
  });

  it("checks the radio again when the speaker says its settings changed", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    const speaker = onNetwork();
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();

    const moved = radioVia("STR", {
      server: { kind: "streborn", name: "STR", setup: "blocked" },
    });
    speaker.radio = moved;
    speaker.events?.onSettingsChange();
    await settle();

    expect(listed()[0]?.radio).toMatchObject({
      kind: "ready",
      serverName: "STR",
      setup: { kind: "blocked", server: "STR" },
    });
  });

  it("keeps a remembered speaker's name when its state comes without one", async () => {
    const speaker = onNetwork();
    const { registry, network, listed, saved, settle } = world({
      stored: [KITCHEN],
    });
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();

    speaker.events?.onState({
      volume: 20,
      isMuted: false,
      connectionState: "connected",
      powerState: "on",
    });

    expect(listed()).toMatchObject([{ name: "Kitchen", status: "online" }]);
    expect(saved).toEqual([]);
  });

  it("shows a reached speaker offline when its live connection drops, and online again when it's back", async () => {
    const speaker = onNetwork();
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();
    const dropped: SpeakerState = {
      volume: 20,
      isMuted: false,
      connectionState: "disconnected",
      powerState: "on",
    };

    speaker.events?.onState(dropped);

    expect(listed()).toMatchObject([{ status: "offline", volume: undefined }]);
    expect(registry.client(KITCHEN.deviceID)).toBeUndefined();

    speaker.events?.onState({ ...dropped, connectionState: "connected" });

    expect(listed()).toMatchObject([{ status: "online", volume: 20 }]);
    expect(registry.client(KITCHEN.deviceID)).toBeDefined();
  });

  it("shows a speaker offline, not connecting, when its live connection never opened", async () => {
    const speaker = onNetwork({ socketDown: true });
    const { registry, network, listed, report, settle } = world({
      stored: [KITCHEN],
    });
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([{ status: "offline" }]);

    speaker.socketDown = false;
    report(KITCHEN.host);

    expect(listed()).toMatchObject([{ status: "online" }]);
  });

  it("keeps a speaker forgotten while it was being reached", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    network.set(KITCHEN.host, onNetwork());
    await registry.restore();

    registry.reconnectAll();
    registry.forget(KITCHEN.deviceID);
    await settle();

    expect(listed()).toEqual([]);
  });

  it("syncs presets to our server only for speakers on it, and only when they change", async () => {
    const ours = onNetwork({
      margeURL: OUR_SERVER,
      account: ACCOUNT,
      presets: PRESETS,
    });
    const other = onNetwork({
      deviceID: "B0F6FD000002",
      presets: PRESETS,
    });
    const { registry, network, synced, find, settle } = world();
    network.set("192.168.1.31", ours);
    network.set("192.168.1.32", other);
    await registry.restore();
    registry.rescan();
    find("192.168.1.31");
    find("192.168.1.32");
    await settle();

    ours.events?.onState({
      volume: 30,
      isMuted: false,
      connectionState: "connected",
      powerState: "on",
      presets: PRESETS,
      margeURL: OUR_SERVER,
      margeAccountUUID: ACCOUNT,
    });
    await settle();

    expect(synced).toEqual([
      { accountId: ACCOUNT, deviceID: KITCHEN.deviceID },
    ]);
  });

  it("doesn't sync presets from a dropped connection's state", async () => {
    const ours = onNetwork({
      margeURL: OUR_SERVER,
      account: ACCOUNT,
      presets: PRESETS,
    });
    const { registry, network, synced, find, settle } = world();
    network.set(KITCHEN.host, ours);
    await registry.restore();
    registry.rescan();
    find(KITCHEN.host);
    await settle();
    expect(synced).toHaveLength(1);

    ours.events?.onState({
      volume: 30,
      isMuted: false,
      connectionState: "disconnected",
      powerState: "on",
      presets: [],
      margeURL: OUR_SERVER,
      margeAccountUUID: ACCOUNT,
    });
    await settle();

    expect(synced).toHaveLength(1);
  });

  it("ends an automatic scan once every listed speaker answered, not one the user asked for", async () => {
    const { registry, network, scanning, settle } = world({
      stored: [KITCHEN],
    });
    network.set(KITCHEN.host, onNetwork());
    await registry.restore();

    registry.reconnectAll();
    await settle();
    expect(scanning()).toBeNull();

    registry.rescan();
    await settle();
    expect(scanning()).toBe("user");
  });

  it("checks the radio after a setup at the speaker's new address, ignoring another device", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    network.set(KITCHEN.host, onNetwork());
    await registry.restore();
    registry.reconnectAll();
    await settle();

    // Another device took the old address; the speaker came back elsewhere.
    network.set(
      KITCHEN.host,
      onNetwork({ deviceID: "B0F6FD000002", radio: radioVia("other") }),
    );
    network.set("192.168.1.31", onNetwork({ radio: radioVia("AfterTouch") }));
    await registry.refreshRadio(KITCHEN.deviceID);
    expect(listed()[0]?.radio).toMatchObject(shownVia("soundcork"));

    await registry.refreshRadio(KITCHEN.deviceID, "192.168.1.31");
    expect(listed()).toMatchObject([
      { host: "192.168.1.31", radio: shownVia("AfterTouch") },
    ]);
  });

  it("shows the radio unreachable when a speaker never answered a check", async () => {
    const { radio: _radio, ...unchecked } = KITCHEN;
    const { registry, listed } = world({ stored: [unchecked] });
    await registry.restore();
    expect(listed()).toMatchObject([{ radio: { kind: "checking" } }]);

    await registry.refreshRadio(KITCHEN.deviceID);

    expect(listed()).toMatchObject([{ radio: { kind: "unreachable" } }]);
  });

  it("judges every listed speaker's radio against our server when it changes, offline ones too", async () => {
    const onOurs: KnownSpeaker = {
      ...KITCHEN,
      radio: radioVia("Revive ST", {
        server: { kind: "revive", name: "Revive ST", setup: "setUp" },
        margeURL: OUR_SERVER,
      }),
    };
    const { registry, listed, setOurServer, settle } = world({
      stored: [onOurs],
    });
    await registry.restore();
    registry.reconnectAll();
    await settle();
    expect(listed()).toMatchObject([
      { status: "offline", radio: { kind: "ready", through: null } },
    ]);

    setOurServer("http://192.168.1.20:3000");
    registry.refreshAllRadio();

    expect(listed()).toMatchObject([
      {
        status: "offline",
        radio: {
          through: "api.revivest.app",
          setup: { kind: "leaving", server: "api.revivest.app" },
        },
      },
    ]);
  });

  it("doesn't let a radio check started before a speaker was forgotten update it once found again", async () => {
    const speaker = onNetwork();
    const {
      registry,
      network,
      listed,
      find,
      holdChecks,
      answerHeldChecks,
      settle,
    } = world();
    network.set("192.168.1.31", speaker);
    await registry.restore();
    holdChecks();
    registry.rescan();
    find("192.168.1.31");
    await settle();

    registry.forget(KITCHEN.deviceID);
    speaker.radio = radioVia("AfterTouch");
    find("192.168.1.31");
    await settle();
    answerHeldChecks();
    await settle();

    expect(listed()[0]?.radio).toMatchObject(shownVia("AfterTouch"));
  });

  it("shows the radio unreachable when another device answers a refresh at the speaker's address", async () => {
    const { radio: _radio, ...unchecked } = KITCHEN;
    const { registry, network, listed } = world({ stored: [unchecked] });
    network.set(KITCHEN.host, onNetwork({ deviceID: "B0F6FD000002" }));
    await registry.restore();

    await registry.refreshRadio(KITCHEN.deviceID);

    expect(listed()).toMatchObject([{ radio: { kind: "unreachable" } }]);
  });

  it("checks reached speakers' radio again on a scan the user asks for", async () => {
    const { registry, network, listed, settle } = world({ stored: [KITCHEN] });
    const speaker = onNetwork();
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();

    speaker.radio = radioVia("AfterTouch");
    registry.rescan();
    await settle();

    expect(listed()[0]?.radio).toMatchObject(shownVia("AfterTouch"));
  });

  it("checks the radio again when the speaker reports another server address", async () => {
    const { registry, network, listed, report, settle } = world({
      stored: [KITCHEN],
    });
    const speaker = onNetwork();
    network.set(KITCHEN.host, speaker);
    await registry.restore();
    registry.reconnectAll();
    await settle();

    speaker.radio = radioVia("AfterTouch");
    report(KITCHEN.host);
    await settle();
    // Same address: the radio checked for it still holds.
    expect(listed()[0]?.radio).toMatchObject(shownVia("soundcork"));

    speaker.margeURL = "http://192.168.1.12:8000";
    report(KITCHEN.host);
    await settle();

    expect(listed()[0]?.radio).toMatchObject(shownVia("AfterTouch"));
  });
});

describe("speaker registry: stereo pairs", () => {
  const LEFT = { deviceID: "0CAE7D6298E9", host: "192.168.1.195" };
  const RIGHT = { deviceID: "EC1127C25A50", host: "192.168.1.189" };
  const GROUP: SpeakerGroup = {
    id: "3271058",
    name: "Living room + Office",
    masterDeviceId: LEFT.deviceID,
    roles: [
      { deviceId: LEFT.deviceID, role: "LEFT", ipAddress: LEFT.host },
      { deviceId: RIGHT.deviceID, role: "RIGHT", ipAddress: RIGHT.host },
    ],
    status: "GROUP_OK",
  };
  const PAIR = {
    id: GROUP.id,
    name: GROUP.name,
    masterDeviceID: LEFT.deviceID,
    roles: [
      { deviceID: LEFT.deviceID, role: "LEFT" as const },
      { deviceID: RIGHT.deviceID, role: "RIGHT" as const },
    ],
  };
  const LIVING_ROOM: KnownSpeaker = {
    ...KITCHEN,
    deviceID: LEFT.deviceID,
    name: "Living room",
    host: LEFT.host,
    pair: PAIR,
  };
  const OFFICE: KnownSpeaker = {
    ...KITCHEN,
    deviceID: RIGHT.deviceID,
    name: "Office",
    host: RIGHT.host,
    pair: PAIR,
  };

  /** Both speakers on the network, each reporting `group` from `/getGroup`. */
  const putOnNetwork = (
    network: Map<string, FakeSpeaker>,
    group: SpeakerGroup | null | undefined,
  ) => {
    network.set(
      LEFT.host,
      onNetwork({ deviceID: LEFT.deviceID, name: "Living room", group }),
    );
    network.set(
      RIGHT.host,
      onNetwork({ deviceID: RIGHT.deviceID, name: "Office", group }),
    );
  };

  it("lists a pair once, as its master named after the pair, and keeps the partner reachable", async () => {
    const { registry, network, listed, find, saved, settle } = world();
    putOnNetwork(network, GROUP);
    await registry.restore();

    registry.rescan();
    find(RIGHT.host);
    find(LEFT.host);
    await settle();

    expect(listed()).toMatchObject([
      {
        deviceID: LEFT.deviceID,
        name: "Living room + Office",
        speakerName: "Living room",
        pair: PAIR,
        pairStatus: "GROUP_OK",
      },
    ]);
    expect(listed()).toHaveLength(1);
    expect(registry.getSnapshot().online).toHaveLength(1);
    expect(
      registry
        .getSnapshot()
        .all.find(({ deviceID }) => deviceID === RIGHT.deviceID),
    ).toMatchObject({ status: "online", speakerName: "Office", pair: PAIR });
    expect(registry.client(RIGHT.deviceID)).toBeDefined();
    expect(saved.at(-1)?.map((entry) => entry.pair)).toEqual([PAIR, PAIR]);
  });

  it("keeps a remembered pair one card while its speakers are offline", async () => {
    const { registry, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    await registry.restore();
    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "connecting", name: PAIR.name },
    ]);

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "offline", name: PAIR.name },
    ]);
    expect(listed()).toHaveLength(1);
  });

  it("lists the partner on its own once the master reports no pair", async () => {
    const { registry, network, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    putOnNetwork(network, null);
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, name: "Living room" },
      { deviceID: RIGHT.deviceID, name: "Office" },
    ]);
    expect(listed().map((speaker) => speaker.pair)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("lists a partner that left the pair while its master is offline, and drops the master's copy", async () => {
    const { registry, network, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    network.set(
      RIGHT.host,
      onNetwork({ deviceID: RIGHT.deviceID, name: "Office", group: null }),
    );
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "offline", name: "Living room" },
      { deviceID: RIGHT.deviceID, status: "online", name: "Office" },
    ]);
    expect(listed().map((speaker) => speaker.pair)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("keeps listing a partner that left the pair, and keeps it when the master's card is forgotten, once it's offline", async () => {
    const { registry, network, listed, report, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    putOnNetwork(network, GROUP);
    network.set(
      RIGHT.host,
      onNetwork({ deviceID: RIGHT.deviceID, name: "Office", group: null }),
    );
    await registry.restore();
    registry.reconnectAll();
    await settle();

    network.get(RIGHT.host)!.socketDown = true;
    report(RIGHT.host);

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "online", pair: PAIR },
      { deviceID: RIGHT.deviceID, status: "offline", name: "Office" },
    ]);

    registry.forget(LEFT.deviceID);

    expect(listed()).toMatchObject([{ deviceID: RIGHT.deviceID }]);
  });

  it("keeps the remembered pair while the speaker's pair isn't read", async () => {
    const { registry, network, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    putOnNetwork(network, undefined);
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "online", pair: PAIR },
    ]);
    expect(listed()).toHaveLength(1);
  });

  it("keeps the remembered pair when a speaker reports a pair without its two speakers", async () => {
    const { registry, network, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    putOnNetwork(network, { ...GROUP, roles: [GROUP.roles[1]] });
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, status: "online", pair: PAIR },
    ]);
    expect(listed()).toHaveLength(1);
  });

  it("names a pair reported without a name after its master", async () => {
    const { registry, network, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    putOnNetwork(network, { ...GROUP, name: "" });
    await registry.restore();

    registry.reconnectAll();
    await settle();

    expect(listed()).toMatchObject([
      { deviceID: LEFT.deviceID, name: "Living room" },
    ]);
  });

  it("forgets both speakers of a pair from its card", async () => {
    const { registry, listed, settle } = world({
      stored: [LIVING_ROOM, OFFICE],
    });
    await registry.restore();
    registry.reconnectAll();
    await settle();

    registry.forget(LEFT.deviceID);

    expect(listed()).toEqual([]);
    expect(registry.getSnapshot().all).toEqual([]);
  });
});
