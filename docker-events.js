
const Docker = require('dockerode');
const { exec, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const rootfs = require('./rootfs');
const { loadMasks, replaceBytes, applyMaskedReplace } = require('./masks');

const DEBUG = process.env.DEBUG === "1";
const LOG_FILE = process.env.LOG_FILE || path.join(__dirname, 'app.log');

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`
Usage:
  node docker-events.js [docker-socket-or-remote-url]

Examples:
  node docker-events.js                            # Use default local socket
  node docker-events.js /var/run/custom.sock       # Use custom local socket
  node docker-events.js tcp://192.168.1.100:2375   # Connect to remote Docker API

Environment Variables:
  DEBUG=1          Enable debug logging
  LOG_FILE=path    Set custom log file location
`);
  process.exit(0);
}

let dockerOptions = { socketPath: '/var/run/docker.sock' }; // default

if (args.length > 0) {
  const dockerTarget = args[0];

  if (dockerTarget.startsWith('tcp://')) {
    const parsed = new url.URL(dockerTarget);
    dockerOptions = {
      host: parsed.hostname,
      port: parsed.port,
      protocol: parsed.protocol.replace(':', ''), // remove trailing ':'
    };
  } else {
    dockerOptions = { socketPath: dockerTarget };
  }
}

const docker = new Docker(dockerOptions);

// Logging helper
function log(...args) {
  const message = args.join(' ');

  // Write to console
  if (DEBUG) console.log(message);

  // Append to logfile
  try {
    fs.appendFileSync(LOG_FILE, message + '\n', 'utf8');
  } catch (err) {
    console.error(`Failed to write to log file: ${err.message}`);
  }
}

function logExec(err, stdout, stderr) {
  if (err) log(`Error: ${err.message}`);
  if (stderr) log(`Stderr: ${stderr}`);
}

// Filesystem helpers
function moveFile(containerRoot, src, dest) {
  if (!rootfs.exists(containerRoot, src)) {
    log(`Source file does not exist, skipping move: ${src} -> ${dest}`);
    try {
      rootfs.createEmpty(containerRoot, dest, 0o400);
      log(`Created empty file at ${dest} with mode 0400`);
    } catch (err) {
      log(`Failed to create file at ${dest}: ${err.message}`);
    }
    return;
  }

  try {
    rootfs.rename(containerRoot, src, dest);
    log(`Moved ${src} -> ${dest}`);
  } catch (err) {
    log(`Failed to move ${src} -> ${dest}: ${err.message}`);
  }
}

function replaceFileContents(containerRoot, filePath, src, dest) {
  if (!rootfs.exists(containerRoot, filePath)) {
    log(`File does not exist, skipping replace ${src} -> ${dest}: ${filePath}`);
    return;
  }

  try {
    const out = replaceBytes(rootfs.read(containerRoot, filePath), Buffer.from(src, 'utf8'), Buffer.from(dest, 'utf8'));

    if (out === null) {
      log(`No replacements made for ${src} -> ${dest} in ${filePath}`);
    } else {
      rootfs.replace(containerRoot, filePath, out);
      log(`Replaced content ${src} -> ${dest}: ${filePath}`);
    }
  } catch (err) {
    log(`Error replacing ${src} -> ${dest} in ${filePath}: ${err.message}`);
  }
}

// Firewall helper
function processFirewallOps(ops, containerPid) {
  if (!Array.isArray(ops)) return;

  const linkFile = `/var/run/netns/${containerPid}`;
  if (!fs.existsSync('/var/run/netns')) fs.mkdirSync('/var/run/netns', { recursive: true });

  try { if (fs.existsSync(linkFile)) fs.unlinkSync(linkFile); } catch (err) { log(err.message); }
  try { fs.symlinkSync(`/proc/${containerPid}/ns/net`, linkFile); } catch (err) { log(err.message); return; }

  ops.forEach(rule => {
    let cmd = `ip netns exec ${containerPid} iptables`;
    if (rule.table) cmd += ` -t ${rule.table}`;
    cmd += ` -I ${rule.chain}`;
    if (rule.inInterface) cmd += ` -i ${rule.inInterface}`;
    if (rule.outInterface) cmd += ` -o ${rule.outInterface}`;
    if (rule.source) cmd += ` -s ${rule.source}`;
    if (rule.conntrack) cmd += ` -m conntrack --ctstate ${rule.conntrack}`;
    cmd += ` -j ${rule.action}`;
    log(`Applying firewall rule: ${cmd}`);
    try {
      const output = execSync(cmd, { stdio: 'pipe' }).toString();
      if (output) log(output);
    } catch (err) {
      log(`Error: ${err.message}`);
    }
  });

  try { fs.unlinkSync(linkFile); } catch (err) { log(err.message); }
}

// Docker event listener
docker.getEvents({ filters: { type: ["container"], event: ["start"] } }, (err, stream) => {
  if (err || !stream) return log(`[Failed to monitor host: ${err}]`);
  log("Docker event listener started.");

  // Docker sends one JSON per line. A chunk can hold many lines, or a part of one
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    lines.filter(line => line.trim()).forEach(line => {
      const { Actor } = JSON.parse(line);
      handleDockerStartEvent(Actor);
    });
  });
});

// Main container handler
function handleDockerStartEvent(Actor) {
  const container = docker.getContainer(Actor.ID);

  container.inspect((err, data) => {
    if (err) return log(`Inspect error: ${err.message}`);
    const labels = data.Config.Labels || {};
    const containerRoot = `/proc/${data.State.Pid}/root`;
    const containerPid = data.State.Pid;
    const maskSpecs = loadMasks(containerRoot);

    // Always show target name and PID
    log(`Target: ${data.Name}, PID: ${containerPid}`);

    let final = null;

    if (labels.dynamic_treasures) {
      const treasureKeys = Object.keys(labels).filter(k => k.startsWith("treasures_"));
      if (treasureKeys.length > 0) {
        try {
          const treasures = treasureKeys
            .sort((a, b) => parseInt(a.split("_")[1], 10) - parseInt(b.split("_")[1], 10))
            .map(k => labels[k])
            .join("");
          const decoded = Buffer.from(treasures, "base64").toString("utf8");
          final = JSON.parse(decoded);
          log("Decoded treasures successfully:", final);
        } catch (e) {
          log("Treasure decode failed:", e.message);
        }
      }
    } else {
      log(`Skipping treasures handling for container ${data.Name}`);
    }

    if (final && final.fs) {
      if (Array.isArray(final.fs.mv)) {
        final.fs.mv.forEach(op => {
          moveFile(containerRoot, op.src, op.dest);
        });
      }
      if (Array.isArray(final.fs.sed)) {
        final.fs.sed.forEach(op => {
          const specs = maskSpecs.filter(s => s.file === op.file);
          if (specs.length && applyMaskedReplace(containerRoot, op.file, specs, op.src, op.dest)) {
            log(`Replaced masked content ${op.src} -> ${op.dest}: ${op.file}`);
            return;
          }
          replaceFileContents(containerRoot, op.file, op.src, op.dest);
        });
      }
    }

    if (final && final.firewall) processFirewallOps(final.firewall, containerPid);

    const ctablesEnv = { ...process.env };
    const labelToEnv = {
      player_id: "player_id",
      target_id: "target_id",
      team_id: "team_id",
      ctf_audit_skip: "CTF_AUDIT_SKIP",
    };

    for (const [label, envName] of Object.entries(labelToEnv)) {
      if (labels[label]) {
        log(`${label}: ${labels[label]}`);
        ctablesEnv[envName] = labels[label];
      }
    }

    log(`Applying ctables to PID: ${containerPid}`);
    exec(`/usr/local/bin/ctables ${containerPid}`, { env: ctablesEnv }, logExec);
  });
}
