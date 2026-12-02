import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const code = readFileSync(new URL('../src/time_doctor_web_report.js', import.meta.url), 'utf8');
const runNode = new Function('$', code);
const named = { name: 'https://example.test/private/address?query=value', entity: 'domain', trackedSec: 41, activeSec: 31, idleSec: 10, idleMins: 0 };
const unnamed = { entity: 'app', trackedSec: 2, activeSec: 2, idleSec: 0, idleMins: 0 };

function collect(data, responses) {
  const rpc = { result: {content: [{type: 'text', text: JSON.stringify({
    timezoneUsed: 'America/New_York', status: 'ok', data: [named, unnamed],
    totalCount: 2, truncated: false, reconciliation: { categorizedSec: 43 }, ...data,
  })}]}, jsonrpc: '2.0', id: 1000 };
  const item = json => ({json});
  const output = item({mcpRaw: 'event: message\ndata: ' + JSON.stringify(rpc)});
  const nodes = {
    'Time Doctor - Report Parameters': [item({timezone: 'America/New_York'})],
    'Time Doctor - Build Web App Requests': [item({userId: 'u1', request: {id: 1000}})],
    'Time Doctor MCP - Web App Usage': responses ?? [output],
    'Time Doctor - Validated Daily Report': [item({reportDate: '2026-12-01'})],
  };
  return runNode(name => ({first: () => nodes[name][0], all: () => nodes[name]}))[0].json.webAppUsage[0];
}

test('retains valid time in rows with missing labels without retaining raw URLs', () => {
  assert.deepEqual(collect(), {
    userId: 'u1', status: 'complete', rows: [
      {name: 'example.test', tracked_sec: 41, active_sec: 31, idle_sec: 10, idle_minutes: 0},
      {name: 'Unidentified app', tracked_sec: 2, active_sec: 2, idle_sec: 0, idle_minutes: 0},
    ],
  });
  assert.equal(collect({data: [named, {...unnamed, entity: 'domain', name: ' ' }]}).rows[1].name, 'Unidentified website');
});

test('keeps actual data gaps partial and rejects wrong timezones', () => {
  for (const data of [
    {truncated: true}, {nextCursor: 'next'}, {totalCount: 3},
    {reconciliation: {categorizedSec: 50}}, {timezoneWarning: 'Possible mismatch'},
    {data: [named, {...unnamed, trackedSec: -1}]}, {data: [named, {...unnamed, entity: 'unknown'}]},
  ]) assert.equal(collect(data).status, 'partial');
  assert.equal(collect({timezoneUsed: 'UTC'}).status, 'unavailable');
  assert.equal(collect({}, []).status, 'unavailable');
});

test('verified no activity remains a complete empty breakdown', () => {
  assert.deepEqual(collect({status: 'no_data_in_range', totalCount: 0, data: [], reconciliation: {categorizedSec: 0}}),
    {userId: 'u1', status: 'complete', rows: []});
});
