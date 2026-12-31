# Floor

**Live audio rooms where every speaker arrives as their own track, so every listener controls each speaker's volume.**

Floor is a small, free, no-account demo of a redesign of X Spaces-style live audio. Open a room, share the link, and talk.

## The problem: one mixed stream

In a typical live audio room (X Spaces and similar), the server mixes every speaker into **one** audio stream before it reaches listeners:

```
Alice mic ─┐
Bob mic   ─┼─► server mixer ─► ONE stream ─► listener hears Alice+Bob+Carl together
Carl mic  ─┘
```

Once voices are mixed, they cannot be separated again. If Bob talks over Alice, a listener who finds Bob annoying has no control: muting Bob would mute Alice too. The only options are to mute the whole room or leave.

## The fix: one track per speaker, mixed on your device

In Floor, each speaker's microphone is sent as a **separate WebRTC audio track**. Nothing is mixed on a server. Your browser receives N tracks and mixes them itself with the Web Audio API, and each speaker passes through their own `GainNode`:

```
Alice track ─► analyser ─► Alice gain ─┐
Bob track   ─► analyser ─► Bob gain   ─┼─► master gain ─► your speakers
Carl track  ─► analyser ─► Carl gain  ─┘
```

Because the voices stay separate until your device mixes them, each listener can:

- set **each speaker's volume** with a slider, or mute them completely;
- have **floor control** automatically turn down anyone talking over the person who has the floor;
- see **who is talking** (the analyser on each track drives a glowing ring) and **how long** each person has talked.

### Honest limitation

A per-speaker **mute** is exact: that track's gain goes to zero. But if a muted person talks **at the same moment** as someone you want to hear, you still hear the person you want, and you do not hear the muted one. That is the improvement over a mixed stream, where you could not do this at all. What per-track mixing cannot do is remove the muted person's voice from the room itself; other listeners make their own choices.

## Features

- **Rooms by URL**: `/?room=abc123`. Start a room and you are the host; anyone opening the link joins as a listener.
- **Roles**: host, speaker, listener. Listeners tap **✋ Raise hand**, and the host approves them from the hand-raise queue (or invites them from the listener list). The host can move a speaker back to listeners.
- **Per-speaker volume slider and mute** on every speaker card. Choices are saved in `localStorage` by speaker name, so someone you muted stays muted the next time, in any room.
- **Floor control** (toggle): whoever started talking first holds the floor and plays at full volume. Anyone who talks over them is ducked to about −15 dB for listeners. The host can also hand the floor to a specific speaker ("Give floor").
- **Speaking indicators**: each track has an analyser; the avatar ring glows green with the voice level.
- **Talk-time meter** per speaker, with share of total talk time. Optional **host turn cap** (30 s to 5 min): a speaker who holds one turn past the cap is ducked until they pause.
- **🔥 reactions** float up over a speaker's avatar and are counted for everyone. Tap a speaker's 🔥 button, or select a speaker and use the big 🔥. Optional **crowd boost**: speakers with more 🔥 get up to about +2 dB.
- **Host controls**: hand-raise queue, floor assignment, turn cap, room-wide floor control switch.
- Dark, mobile-first UI that works in Chrome on a low-cost Android phone.

## How it is built

- Static site: plain HTML, CSS and JavaScript. No build step, no backend, no accounts.
- **Signaling**: [PeerJS](https://peerjs.com/) 1.5.5 (vendored in `vendor/`) with the free public PeerJS cloud broker. No keys.
- **Connectivity**: public STUN servers (Google, Cloudflare) plus the PeerJS public TURN relays for peers behind strict NATs.
- **Topology**: a star of data connections to the host (roster, roles, hand queue, settings, reactions) and a **mesh of one-way media calls**: every speaker calls every other participant and sends only their own microphone track. A listener who is approved to speak turns on their mic and calls everyone.
- The host is the room: the host's peer id is derived from the room code. If the host leaves, the room stops; the host reopening the same room on the same device reclaims it.

## Scale limit and the production path

The mesh means every speaker uploads their audio once per other participant. That is fine for **about 6 speakers and a handful of listeners** (Floor caps speakers at 6). Beyond that, upload bandwidth and connection count on each speaker's phone grow linearly.

For real scale, the production path is an **SFU** (selective forwarding unit) such as self-hosted [LiveKit](https://livekit.io/): each speaker uploads once to the SFU, the SFU forwards each speaker as a separate track to every listener, and the client-side per-speaker gain design stays exactly the same. The SFU needs a server and credentials, which is why this demo uses the keyless mesh.

Other demo limits:

- No TURN over TLS is configured, so a few very restrictive networks may fail to connect.
- Names are self-chosen and not unique; saved volume preferences are keyed by name.
- Nothing is recorded.
- Browsers need a user gesture before audio can play; if the browser blocks it, a "Tap to enable audio" button appears.

## Run locally

```bash
python3 -m http.server 8765
# open http://localhost:8765/ in two browser windows
```

Microphone access requires HTTPS or localhost.

## Try it

1. On a laptop, open the site, enter a name, and tap **Start a room**.
2. On a phone, open the copied link (`?room=...`), enter a name, and tap **Join as listener**.
3. On the phone, tap **Raise hand**. On the laptop, approve it in the host controls.
4. Now both devices are speakers. Open the link on a third device as a listener and use the sliders to turn one speaker down.

## License

MIT © 2026 der_zuhalter
