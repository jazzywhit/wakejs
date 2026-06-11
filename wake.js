#!/usr/bin/env node
"use strict";

const dgram = require("dgram");
const os = require("os");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { execFile } = require("child_process");

const DEFAULT_CONFIG = path.join(__dirname, "devices.json");
const WOL_PORTS = [9, 7]; // discard + echo; both are conventional for WoL

function usage() {
  console.log(`Usage: wake.js [name|MAC] [options]

Wake a machine on the LAN by sending a Wake-on-LAN magic packet.
With no target, an interactive picker lists the systems in the config file.

Arguments:
  name        A device name from the config file
  MAC         A MAC address, e.g. D8:43:AE:B7:4D:F9 or d8-43-ae-b7-4d-f9

Options:
  -c, --config <path>      Config file (default: devices.json next to script)
  -b, --broadcast <addr>   Broadcast address (default: config's, else auto)
  -i, --ip <addr>          Host IP to poll when using --wait
  -w, --wait               Poll until the host responds to ping (max ~120s)
  -l, --list               List configured devices and exit
  -h, --help               Show this help

Examples:
  wake.js                  # interactive picker
  wake.js astral
  wake.js astral --wait
  wake.js D8:43:AE:B7:4D:F9 -b 192.168.138.255`);
}

function loadConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") {
      return { broadcast: null, devices: [] };
    }
    throw new Error(`Cannot read config ${configPath}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Invalid JSON in ${configPath}: ${e.message}`);
  }
  const devices = Array.isArray(parsed.devices) ? parsed.devices : [];
  return { broadcast: parsed.broadcast || null, devices };
}

function findDevice(config, name) {
  const key = name.toLowerCase();
  return config.devices.find((d) => (d.name || "").toLowerCase() === key) || null;
}

function parseMac(mac) {
  const parts = String(mac).trim().split(/[:\-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-fA-F]{2}$/.test(p))) {
    throw new Error(`Invalid MAC address: "${mac}"`);
  }
  return Buffer.from(parts.map((h) => parseInt(h, 16)));
}

function buildMagicPacket(macBuf) {
  // 6 bytes of 0xFF followed by the MAC repeated 16 times = 102 bytes.
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(macBuf)]);
}

// Default broadcast address derived from the first non-internal IPv4 interface.
function autoBroadcast() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === "IPv4" && !a.internal && a.address && a.netmask) {
        const ip = a.address.split(".").map(Number);
        const mask = a.netmask.split(".").map(Number);
        return ip.map((o, i) => o | (~mask[i] & 0xff)).join(".");
      }
    }
  }
  return "255.255.255.255";
}

function sendMagicPacket(macBuf, broadcast) {
  return new Promise((resolve, reject) => {
    const packet = buildMagicPacket(macBuf);
    const socket = dgram.createSocket("udp4");
    socket.once("error", (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      let remaining = WOL_PORTS.length;
      for (const port of WOL_PORTS) {
        socket.send(packet, 0, packet.length, port, broadcast, (err) => {
          if (err) console.error(`  port ${port}: ${err.message}`);
          else console.log(`  sent ${packet.length} bytes -> ${broadcast}:${port}`);
          if (--remaining === 0) {
            socket.close();
            resolve();
          }
        });
      }
    });
  });
}

// ICMP probe. Many hosts (e.g. default Windows Firewall) drop Echo Requests,
// so a false here does NOT prove the host is down -- see arpLookup fallback.
function icmpPing(ip) {
  return new Promise((resolve) => {
    // macOS/BSD ping: -c count, -t timeout(seconds)
    execFile("ping", ["-c", "1", "-t", "1", ip], (err) => resolve(!err));
  });
}

// Lenient MAC parse for arp output, whose octets aren't zero-padded
// (e.g. "bc:d0:74:8:c0:15"). Returns a 6-byte Buffer or null.
function macToBuffer(mac) {
  const parts = String(mac).trim().split(":");
  if (parts.length !== 6) return null;
  const bytes = parts.map((h) => parseInt(h, 16));
  if (bytes.some((b) => Number.isNaN(b) || b < 0 || b > 255)) return null;
  return Buffer.from(bytes);
}

// Reads the kernel ARP cache for ip. Returns the resolved MAC (Buffer) or null
// if there's no entry or it's "(incomplete)". ARP works at layer 2, below host
// firewalls, so an awake host on the same subnet resolves even if it drops ICMP.
function arpLookup(ip) {
  return new Promise((resolve) => {
    execFile("arp", ["-n", ip], (err, stdout) => {
      const out = stdout || "";
      if (/incomplete/i.test(out)) return resolve(null);
      const m = /\bat\s+([0-9a-fA-F:]+)/.exec(out);
      resolve(m ? macToBuffer(m[1]) : null);
    });
  });
}

// Layered liveness check: ICMP first (fast/accurate when allowed), then ARP.
// expectedMac (Buffer|null) guards the ARP path against another host holding ip.
async function isUp(ip, expectedMac) {
  if (await icmpPing(ip)) return { up: true, via: "ping" };
  // The ping above also nudged the kernel to (re)resolve ARP for ip.
  const mac = await arpLookup(ip);
  if (mac && (!expectedMac || mac.equals(expectedMac))) {
    return { up: true, via: "arp" };
  }
  return { up: false };
}

async function waitForHost(ip, expectedMac, maxSeconds = 120) {
  if (!ip) {
    console.log("\n(no IP known for this target; skipping --wait)");
    return false;
  }
  process.stdout.write(`\nWaiting for ${ip} to come online`);
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const res = await isUp(ip, expectedMac);
    if (res.up) {
      console.log(` online! (via ${res.via})`);
      return true;
    }
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`\nStill offline after ~${maxSeconds}s.`);
  return false;
}

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, (a) => resolve(a.trim())));
}

function listDevices(config) {
  if (config.devices.length === 0) {
    console.log("No devices configured.");
    return;
  }
  console.log("Configured devices:");
  for (const d of config.devices) {
    const desc = d.description ? `  - ${d.description}` : "";
    console.log(`  ${d.name.padEnd(12)} ${d.mac.padEnd(19)} ${(d.ip || "").padEnd(15)}${desc}`);
  }
}

// Interactive picker. Returns { macBuf, ip, broadcast, label, wait } or null if cancelled.
async function interactiveSelect(config) {
  if (!process.stdin.isTTY) {
    throw new Error("No target given and no interactive terminal available.");
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Select a system to wake:");
    config.devices.forEach((d, i) => {
      const desc = d.description ? `   (${d.description})` : "";
      console.log(`  ${i + 1}) ${d.name.padEnd(12)} ${d.mac}${desc}`);
    });
    const customIdx = config.devices.length + 1;
    console.log(`  ${customIdx}) enter a MAC address manually`);
    console.log("  q) quit");

    let device = null;
    let macInput = null;
    while (true) {
      const choice = await ask(rl, "> ");
      if (choice.toLowerCase() === "q" || choice === "") {
        return null;
      }
      const n = Number(choice);
      if (Number.isInteger(n) && n >= 1 && n <= config.devices.length) {
        device = config.devices[n - 1];
        break;
      }
      if (n === customIdx) {
        macInput = await ask(rl, "MAC address: ");
        try {
          parseMac(macInput);
          break;
        } catch (e) {
          console.log(`  ${e.message}`);
          macInput = null;
          continue;
        }
      }
      console.log("  Invalid choice, try again.");
    }

    const macBuf = parseMac(device ? device.mac : macInput);
    const ip = device ? device.ip || null : null;
    const broadcast = (device && device.broadcast) || config.broadcast || autoBroadcast();
    const label = device ? `${device.name} (${device.mac})` : macInput;

    let wait = false;
    if (ip) {
      const ans = (await ask(rl, "Wait for it to come online? [y/N] ")).toLowerCase();
      wait = ans === "y" || ans === "yes";
    }
    return { macBuf, ip, broadcast, label, wait };
  } finally {
    rl.close();
  }
}

function parseArgs(argv) {
  const opts = { target: null, broadcast: null, ip: null, config: DEFAULT_CONFIG, wait: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-l":
      case "--list":
        opts.list = true;
        break;
      case "-w":
      case "--wait":
        opts.wait = true;
        break;
      case "-b":
      case "--broadcast":
        opts.broadcast = argv[++i];
        break;
      case "-i":
      case "--ip":
        opts.ip = argv[++i];
        break;
      case "-c":
      case "--config":
        opts.config = argv[++i];
        break;
      default:
        if (!opts.target) opts.target = arg;
        else throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  if (opts.help) {
    usage();
    process.exit(0);
  }

  let config;
  try {
    config = loadConfig(opts.config);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  if (opts.list) {
    listDevices(config);
    process.exit(0);
  }

  let macBuf, ip, broadcast, label, wait;

  if (opts.target) {
    const device = findDevice(config, opts.target);
    try {
      macBuf = parseMac(device ? device.mac : opts.target);
    } catch (e) {
      console.error(e.message);
      process.exit(2);
    }
    ip = opts.ip || (device && device.ip) || null;
    broadcast = opts.broadcast || (device && device.broadcast) || config.broadcast || autoBroadcast();
    label = device ? `${device.name} (${device.mac})` : opts.target;
    wait = opts.wait;
  } else {
    let selection;
    try {
      selection = await interactiveSelect(config);
    } catch (e) {
      console.error(e.message);
      usage();
      process.exit(2);
    }
    if (!selection) {
      console.log("Cancelled.");
      process.exit(0);
    }
    ({ macBuf, ip, broadcast, label, wait } = selection);
    // CLI flags still override interactive defaults when provided.
    if (opts.broadcast) broadcast = opts.broadcast;
    if (opts.ip) ip = opts.ip;
    if (opts.wait) wait = true;
  }

  console.log(`Waking ${label}`);
  try {
    await sendMagicPacket(macBuf, broadcast);
  } catch (e) {
    console.error(`Failed to send magic packet: ${e.message}`);
    process.exit(1);
  }

  if (wait) {
    const up = await waitForHost(ip, macBuf);
    process.exit(up ? 0 : 1);
  }
}

main();
