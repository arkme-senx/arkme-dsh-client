const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const cleanup = require('../scripts/ci/cleanup-artifacts.cjs');
function fixture(artifacts, errors = {}) {
  const calls = [], warnings = [];
  const list = () => {};
  return {
    calls, warnings,
    args: {
      batch: 'batch-a', context: {repo: {owner: 'owner', repo: 'client'}, runId: 42},
      core: {info() {}, warning(message) {warnings.push(message);}},
      github: {
        paginate: async (endpoint, params) => {
          assert.equal(endpoint, list);
          assert.deepEqual(params, {owner: 'owner', repo: 'client', run_id: 42, per_page: 100});
          calls.push('snapshot'); return artifacts;
        },
        rest: {actions: {
          listWorkflowRunArtifacts: list,
          deleteArtifact: async params => {
            assert.equal(params.owner, 'owner'); assert.equal(params.repo, 'client');
            calls.push(params.artifact_id);
            if (errors[params.artifact_id]) throw errors[params.artifact_id];
          },
        }},
      },
    },
  };
}
test('deletes only this batch and reservation attempts in the current run', async () => {
  const f = fixture([
    {id: 1, name: 'arkme-batch-a-macos', size_in_bytes: 100},
    {id: 2, name: 'arkme-batch-a-windows', size_in_bytes: 200},
    {id: 3, name: 'arkme-batch-a-publication', size_in_bytes: 10},
    {id: 4, name: 'reservation-1'}, {id: 5, name: 'reservation-2'},
    {id: 6, name: 'arkme-other-macos'}, {id: 7, name: 'diagnostics'},
    {id: 8, name: 'reservation-3', expired: true},
    {id: 9, name: 'reservation-4', workflow_run: {id: 99}},
    {id: 10, name: 'reservation-1-backup'},
  ]);
  assert.deepEqual(await cleanup(f.args), {deleted: 5, bytes: 310});
  assert.deepEqual(f.calls, ['snapshot', 1, 2, 3, 4, 5]);
});
test('retries are idempotent for missing artifacts and empty inventories', async () => {
  const f = fixture([{id: 1, name: 'reservation-1'}], {1: {status: 404}});
  assert.deepEqual(await cleanup(f.args), {deleted: 0, bytes: 0});
  assert.equal(f.warnings.length, 0);
  assert.deepEqual(await cleanup(fixture([]).args), {deleted: 0, bytes: 0});
});
test('attempts remaining artifacts on deletion failure and reports failure', async () => {
  const f = fixture([{id: 1, name: 'reservation-1'}, {id: 2, name: 'reservation-2'}], {1: {status: 403}});
  await assert.rejects(cleanup(f.args), /Failed to delete 1/);
  assert.deepEqual(f.calls, ['snapshot', 1, 2]); assert.equal(f.warnings.length, 1);
});
test('missing batch or inventory failure cannot delete artifacts', async () => {
  const f = fixture([]);
  await assert.rejects(cleanup({...f.args, batch: ''}), /Missing release batch/);
  assert.deepEqual(f.calls, []);
  f.args.github.paginate = async () => {throw new Error('API unavailable');};
  await assert.rejects(cleanup(f.args), /API unavailable/);
  assert.deepEqual(f.calls, []);
});
test('workflow permits cleanup only after publication, including already-published reruns', () => {
  const workflow = readFileSync('.github/workflows/build-pre-release.yml', 'utf8');
  const job = workflow.split('  cleanup-artifacts:\n')[1].split('  sync-dev:\n')[0];
  const expression = job.split('    if: >-\n')[1].split('    runs-on:')[0].trim();
  const permitted = Function('needs', 'cancelled', `return (${expression})`);
  for (const reserve of ['success', 'failure', 'skipped', 'cancelled']) {
    for (const publish of ['success', 'failure', 'skipped', 'cancelled']) {
      for (const published of ['true', 'false']) {
        for (const cancelled of [true, false]) {
          const needs = {reserve: {result: reserve, outputs: {published}}, publish: {result: publish}};
          assert.equal(permitted(needs, () => cancelled), !cancelled && reserve === 'success' && (publish === 'success' || published === 'true'));
        }
      }
    }
  }
  assert.match(job, /needs: \[reserve, publish\]/);
  assert.match(job, /continue-on-error: true/);
  assert.match(job, /actions: write/);
  assert.doesNotMatch(job, /secrets\./);
});
