const fs = require('fs');
const crypto = require('crypto');

const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY } = fs.constants;
const O_PATH = 0o10000000; // not in fs.constants
const MAX_LINKS = 40;

// File operations inside a container root (/proc/<pid>/root).
//
// The container controls its own files, so a path can hold symlinks that point to files of the host,
// and they can change at any time. Every path is walked one directory at a time from the container root,
// through open directory descriptors, and symlinks are resolved against the container root.

const at = (dir, name) => `/proc/self/fd/${dir}/${name}`;
const split = p => p.split('/').filter(part => part && part !== '.');

function readLink(file) {
  try {
    return fs.readlinkSync(file);
  } catch (err) {
    if (err.code === 'EINVAL' || err.code === 'ENOENT') return null; // not a symlink or missing
    throw err;
  }
}

// Calls action(dir, name) with the descriptor of the directory that holds the file, and the name in it.
// The last part of the path is resolved when it is a symlink, only if follow is true
function within(root, file, follow, action) {
  const dirs = [fs.openSync(root, O_PATH | O_DIRECTORY)];
  try {
    const parts = split(file);
    let links = 0;
    while (parts.length) {
      const name = parts.shift();
      const dir = dirs[dirs.length - 1];
      if (name === '..') {
        if (dirs.length > 1) fs.closeSync(dirs.pop());
        continue;
      }
      const last = parts.length === 0;
      const link = last && !follow ? null : readLink(at(dir, name));
      if (link !== null) {
        if (++links > MAX_LINKS) throw new Error(`Too many symlinks: ${file}`);
        if (link.startsWith('/')) while (dirs.length > 1) fs.closeSync(dirs.pop());
        parts.unshift(...split(link));
        continue;
      }
      if (last) return action(dir, name);
      dirs.push(fs.openSync(at(dir, name), O_PATH | O_DIRECTORY | O_NOFOLLOW));
    }
    throw new Error(`Not a file: ${file}`);
  } finally {
    dirs.forEach(fd => fs.closeSync(fd));
  }
}

// Calls action(file, stat) with a path that always leads to the same regular file.
// Devices and pipes are never opened
function withFile(dir, name, action) {
  const fd = fs.openSync(at(dir, name), O_PATH | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${name}`);
    return action(`/proc/self/fd/${fd}`, stat);
  } finally {
    fs.closeSync(fd);
  }
}

function exists(root, file) {
  try {
    return within(root, file, true, (dir, name) => { fs.lstatSync(at(dir, name)); return true; });
  } catch (err) {
    return false;
  }
}

function read(root, file) {
  return within(root, file, true, (dir, name) => withFile(dir, name, f => fs.readFileSync(f)));
}

function unlink(root, file) {
  within(root, file, false, (dir, name) => fs.unlinkSync(at(dir, name)));
}

function rename(root, src, dest) {
  within(root, src, false, (srcDir, srcName) =>
    within(root, dest, false, (destDir, destName) =>
      fs.renameSync(at(srcDir, srcName), at(destDir, destName))));
}

// Creates the file, or empties it when it exists
function createEmpty(root, file, mode) {
  within(root, file, false, (dir, name) => {
    try {
      fs.closeSync(fs.openSync(at(dir, name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode));
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    withFile(dir, name, f => {
      fs.truncateSync(f);
      fs.chmodSync(f, mode);
    });
  });
}

// Writes the data to the same file
function write(root, file, data) {
  within(root, file, true, (dir, name) => withFile(dir, name, f => fs.writeFileSync(f, data)));
}

// Replaces the file with a new one that has the same owner and mode, as sed -i does,
// so that files that are being executed can be changed
function replace(root, file, data) {
  within(root, file, true, (dir, name) => withFile(dir, name, (f, stat) => {
    const tmp = at(dir, `.${crypto.randomBytes(8).toString('hex')}`);
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fchownSync(fd, stat.uid, stat.gid);
      fs.fchmodSync(fd, stat.mode & 0o7777);
      fs.renameSync(tmp, at(dir, name));
    } catch (err) {
      fs.unlinkSync(tmp);
      throw err;
    } finally {
      fs.closeSync(fd);
    }
  }));
}

module.exports = { exists, read, write, replace, rename, unlink, createEmpty };
