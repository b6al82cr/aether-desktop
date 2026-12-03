'use strict';

const path = require('node:path');

function splitWindowsCommandLine(commandLine) {
  const input = String(commandLine || '');
  const args = [];
  let index = 0;

  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index])) index++;
    if (index >= input.length) break;

    let value = '';
    let quoted = false;
    while (index < input.length) {
      if (!quoted && /\s/.test(input[index])) break;

      let slashCount = 0;
      while (input[index] === '\\') {
        slashCount++;
        index++;
      }

      if (input[index] === '"') {
        value += '\\'.repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 1) {
          value += '"';
          index++;
        } else if (quoted && input[index + 1] === '"') {
          value += '"';
          index += 2;
        } else {
          quoted = !quoted;
          index++;
        }
        continue;
      }

      value += '\\'.repeat(slashCount);
      if (index < input.length && (quoted || !/\s/.test(input[index]))) {
        value += input[index++];
      }
    }
    args.push(value);
    while (index < input.length && /\s/.test(input[index])) index++;
  }

  return args;
}

function getUserDataDir(commandLine) {
  const args = splitWindowsCommandLine(commandLine);
  if (args.some((arg, index) => arg.toLowerCase() === '--type=renderer' ||
      (arg.toLowerCase() === '--type' && String(args[index + 1] || '').toLowerCase() === 'renderer'))) {
    return null;
  }

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.toLowerCase().startsWith('--user-data-dir=')) return arg.slice(arg.indexOf('=') + 1) || null;
    if (arg.toLowerCase() === '--user-data-dir') return args[index + 1] || null;
  }
  return null;
}

function parseProcessInventory(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    throw new Error('QQ 进程清单不是有效 JSON。');
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.some(row => !row || typeof row !== 'object' || !Number.isSafeInteger(Number(row.processId)) ||
      Number(row.processId) <= 0 || typeof row.commandLine !== 'string' || !row.commandLine.trim())) {
    throw new Error('QQ 进程清单不完整：至少一个进程的命令行不可读取。');
  }
  return rows.map(row => ({
    processId: Number(row.processId),
    commandLine: row.commandLine
  }));
}

function normalizeWindowsPath(value) {
  const unquoted = String(value || '').trim().replace(/^"([\s\S]*)"$/, '$1');
  if (!unquoted) return '';
  return path.win32.normalize(unquoted.replace(/\//g, '\\')).replace(/\\+$/, '').toLowerCase();
}

function createQqProfileAllocator() {
  const reserved = new Set();

  return {
    reserve(commandLines, multiRoot) {
      const occupied = new Set();
      for (const row of commandLines) {
        const userDataDir = getUserDataDir(row && row.commandLine);
        const key = normalizeWindowsPath(userDataDir);
        if (key) occupied.add(key);
      }

      for (let slot = 2; ; slot++) {
        const profile = `qq-${slot}`;
        const directory = path.win32.join(String(multiRoot || ''), profile);
        const key = normalizeWindowsPath(directory);
        if (occupied.has(key) || reserved.has(key)) continue;
        reserved.add(key);
        let released = false;
        return {
          profile,
          directory,
          release() {
            if (released) return;
            released = true;
            reserved.delete(key);
          }
        };
      }
    }
  };
}

module.exports = {
  createQqProfileAllocator,
  getUserDataDir,
  normalizeWindowsPath,
  parseProcessInventory,
  splitWindowsCommandLine
};
