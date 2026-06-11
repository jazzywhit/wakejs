# wake

A tiny, dependency-free Wake-on-LAN tool. It sends the standard 102-byte "magic
packet" over UDP to wake a machine on your local network.

- Pure Node.js — uses only built-in modules (`dgram`, `readline`, `fs`). Nothing to install.
- Reads systems from an editable `devices.json` config.
- Interactive picker when run with no arguments, or wake directly by name/MAC.
- Optional `--wait` to poll until the target is back online.

## Requirements

- Node.js (see [`.nvmrc`](./.nvmrc)). With [nvm](https://github.com/nvm-sh/nvm):

```bash
nvm use
```

- The target machine must have **Wake-on-LAN enabled** (BIOS + OS). See
  [Target setup](#target-setup) below.

## Setup

Create your local device config from the template (see [Configuration](#configuration)):

```bash
cp devices.example.json devices.json
# then edit devices.json with your machines
```

## Usage

```bash
# Interactive picker (lists devices from devices.json)
node wake.js

# Wake a configured device by name
node wake.js astral

# Wake and wait until it responds to ping
node wake.js astral --wait

# Wake an arbitrary MAC address
node wake.js D8:43:AE:B7:4D:F9 --broadcast 192.168.138.255

# List configured devices
node wake.js --list
```

The script is executable, so `./wake.js astral` works too.

Optional shell alias (add to `~/.zshrc`) to call it from anywhere:

```bash
alias wake='node ~/projects/wake/wake.js'
```

### Options

| Flag | Description |
| --- | --- |
| `-c, --config <path>` | Config file to use (default: `devices.json` next to the script) |
| `-b, --broadcast <addr>` | Broadcast address to send to (overrides config; defaults to auto-detected) |
| `-i, --ip <addr>` | Host IP to poll when using `--wait` |
| `-w, --wait` | Poll until the host comes online (max ~120s); see [How `--wait` detects "online"](#how---wait-detects-online) |
| `-l, --list` | List configured devices and exit |
| `-h, --help` | Show help |

## Configuration

Devices live in `devices.json`, which is **git-ignored** so your own MACs/IPs
stay out of the repo. Create it from the template on first use:

```bash
cp devices.example.json devices.json
```

Then edit `devices.json` to add or remove entries over time:

```json
{
  "broadcast": "192.168.138.255",
  "devices": [
    {
      "name": "astral",
      "description": "MSI X670E Tomahawk desktop (Realtek 2.5GbE)",
      "mac": "D8:43:AE:B7:4D:F9",
      "ip": "192.168.138.112"
    }
  ]
}
```

- `broadcast` (top level): default broadcast address for all devices. If omitted,
  the script auto-detects it from your active network interface.
- `name`: short identifier used on the command line and in the picker.
- `mac`: target MAC address (`:` or `-` separated).
- `ip` (optional): used by `--wait` to check when the host is back up.
- `broadcast` (per device, optional): overrides the top-level broadcast.

## Target setup

Wake-on-LAN must be enabled on the machine you want to wake. For waking from a
**full shutdown (S5)** — not just sleep — all of the following usually matter:

**BIOS/UEFI**
- Enable the network wake option (e.g. "Resume By PCI-E Device" / "Power On By
  Onboard LAN").
- Disable **ErP / EuP Ready**. When enabled, it cuts standby power to the network
  card after shutdown, so WoL can't work from S5.

**Windows**
- Disable **Fast Startup** (Control Panel → Power Options → "Choose what the power
  buttons do"). Fast Startup makes "Shut down" a hybrid hibernate and commonly
  breaks WoL from a full power-off.
- In Device Manager → your Ethernet adapter → Properties:
  - **Power Management:** check "Allow this device to wake the computer" and
    "Only allow a magic packet to wake the computer".
  - **Advanced:** enable "Wake on Magic Packet".

A lit Ethernet port LED while the machine is powered off is a good sign that
standby power is reaching the NIC and WoL has a chance of working.

## How it works

A magic packet is a UDP datagram containing 6 bytes of `0xFF` followed by the
target's 6-byte MAC address repeated 16 times (102 bytes total). It's sent to the
subnet broadcast address on UDP ports 9 and 7. A NIC armed for WoL wakes the
machine when it sees this packet addressed to its MAC.

## How `--wait` detects "online"

`--wait` polls every couple of seconds using a layered check, because many
machines (notably default **Windows Firewall**) silently drop inbound ICMP and
TCP, so a plain ping never succeeds even when the host is fully awake:

1. **ICMP ping** — fast and accurate when the host allows Echo Requests.
2. **ARP fallback** — if ping fails, the script reads the kernel ARP cache for
   the host's IP. ARP operates at layer 2, *below* the host firewall, so an awake
   machine on the same subnet resolves to its MAC even when it ignores ping. The
   resolved MAC is matched against the device's configured MAC to be sure it's
   the right host.

The script prints how it confirmed the host, e.g. `online! (via ping)` or
`online! (via arp)`.

**ARP caveat:** for a short window right after you shut a machine down, a stale
"resolved" entry can linger in the Mac's ARP cache, which would read as `via arp`
"online" even though the host is off (macOS won't let us flush a single entry
without `sudo`). Once the entry ages out, ARP detection is accurate. For
always-accurate detection, allow ICMP Echo Requests through the target's firewall
(on Windows: enable "File and Printer Sharing (Echo Request - ICMPv4-In)"), and
the `via ping` path will be used.

## Notes & limitations

- WoL is a **local network** mechanism. Broadcasts don't cross routers, so this
  wakes machines on the same subnet. Waking over the internet requires extra
  router configuration (port forwarding to a broadcast, or a relay).
- The target must remain plugged in with standby power; some machines also need
  the NIC link kept alive (managed switch settings, etc.).
