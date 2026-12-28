"""Exercise the delivery steps offline; replace only the Git/GHCR boundary."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

WORKFLOWS = Path(__file__).resolve().parents[2] / '.github/workflows'
SHA = 'a' * 40
DIGEST = 'sha256:' + 'b' * 64


def workflow(name):
    return yaml.load((WORKFLOWS / f'{name}.yaml').read_text(), Loader=yaml.BaseLoader)


class ImageDeliveryTests(unittest.TestCase):
    def run_step(self, step, boundary, **env):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'output'
            result = subprocess.run(['bash', '-eo', 'pipefail', '-c', boundary + '\n' + step],
                                    capture_output=True, text=True, env={
                'PATH': os.environ['PATH'], 'RUNNER_TEMP': tmp, 'GITHUB_OUTPUT': str(output),
                'GITHUB_SERVER_URL': 'https://example.invalid', 'GITHUB_REPOSITORY': 'whzy1314/printbench',
                'GITHUB_REF': 'refs/heads/main', 'PUSH_DELETED': 'false',
                'GITHUB_SHA': SHA, 'IMAGE_DIGEST': DIGEST, 'IMAGE': 'ghcr.io/whzy1314/printbench', **env,
            })
            return result, output.read_text() if output.exists() else ''

    def test_ci_requires_successful_tests_and_publish(self):
        jobs = workflow('test')['jobs']
        self.assertIn('publish', jobs, 'CI never calls the image publisher')
        self.assertEqual(jobs['publish']['needs'], 'tests')
        self.assertEqual(jobs['publish']['uses'], './.github/workflows/publish-image.yaml')
        self.assertEqual(jobs['promote']['needs'], 'publish')
        for name in ('publish', 'promote'):
            self.assertIn('success()', jobs[name]['if'])
            self.assertIn("github.event_name == 'push'", jobs[name]['if'])
            self.assertIn("github.ref == 'refs/heads/main'", jobs[name]['if'])
        self.assertEqual(jobs['promote']['concurrency']['queue'], 'max')
        self.assertIn("vars.IMAGE_PROMOTION_PAUSED != 'true'", jobs['promote']['if'])
        self.assertEqual(workflow('test')['permissions'], {'contents': 'read'})
        self.assertEqual(jobs['publish']['permissions'], {'contents': 'read', 'packages': 'write'})
        self.assertEqual(jobs['promote']['permissions'], {'contents': 'write'})

    def test_wrong_case_and_deleted_refs_stop_before_side_effects(self):
        publish = workflow('publish-image')['jobs']['publish']
        build = next(s['run'] for s in publish['steps'] if s.get('id') == 'build')
        promote = workflow('test')['jobs']['promote']['steps'][0]['run']
        boundary = r'''
          docker() { echo 'Docker reached' >&2; return 99; }
          git() {
            if [[ "$*" == 'rev-parse HEAD' ]]; then printf '%s\n' "$GITHUB_SHA"; return; fi
            echo 'Promotion reached' >&2; return 99
          }
        '''
        for name, step in (('build', build), ('promote', promote)):
            for invalid in ({'GITHUB_REF': 'refs/heads/Main'},
                            {'GITHUB_REPOSITORY': 'whzy1314/PrintBench'}, {'PUSH_DELETED': 'true'}):
                with self.subTest(step=name, invalid=invalid):
                    result, output = self.run_step(step, boundary, **invalid)
                    self.assertNotIn('reached', result.stderr)
                    self.assertEqual((result.returncode, output), (1, ''))

    def test_only_verified_public_image_exposes_digest(self):
        job = workflow('publish-image')['jobs']['publish']
        verify = next((s for s in job['steps'] if s.get('id') == 'verify'), None)
        self.assertIsNotNone(verify, 'publisher does not verify a public pull')
        self.assertEqual(verify['if'], "github.event_name == 'push'")
        docker = r'''
          docker() {
            [[ -z ${GHCR_TOKEN-} && $(<"$DOCKER_CONFIG/config.json") == '{"auths":{"ghcr.io":{}}}' ]] || return 99
            local image=ghcr.io/whzy1314/printbench
            case "$1 $2 $3" in
              'buildx imagetools inspect')
                [[ ${@: -1} == "$image:$GITHUB_SHA" ]] || return 1
                printf '%s\n' "${TAG_DIGEST:-$IMAGE_DIGEST}" ;;
              'pull --platform linux/amd64')
                [[ $4 == "$image@$IMAGE_DIGEST" && -z ${PULL_FAILURE-} ]] || return 1 ;;
              'image inspect --format')
                [[ $5 == "$image@$IMAGE_DIGEST" ]] || return 1
                printf '%s %s\n' "${PLATFORM:-linux/amd64}" "${REVISION:-$GITHUB_SHA}" ;;
              *) return 99 ;;
            esac
          }
        '''
        for invalid in ({'TAG_DIGEST': 'mismatch'}, {'PULL_FAILURE': 'true'},
                        {'PLATFORM': 'linux/arm64'}, {'REVISION': 'different'}):
            with self.subTest(invalid=invalid):
                result, output = self.run_step(verify['run'], docker, **invalid)
                self.assertEqual((result.returncode, output), (1, ''), result.stderr)
        result, output = self.run_step(verify['run'], docker)
        self.assertEqual((result.returncode, output), (0, f'digest={DIGEST}\n'), result.stderr)

    def test_promotion_fails_closed_and_does_not_rewind(self):
        job = workflow('test')['jobs'].get('promote')
        self.assertIsNotNone(job, 'no release promotion job')
        git = r'''
          git() {
            local base=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
            local commit=cccccccccccccccccccccccccccccccccccccccc
            case " $* " in
              ' init '*) ;;
              ' fetch '*) ;;
              ' rev-parse FETCH_HEAD ') printf '%s\n' "$base" ;;
              ' ls-tree '*) printf '%s\n' "${TREE:-100644 release.json}" ;;
              ' cat-file blob '*) printf '%s\n' "$PREVIOUS" ;;
              ' hash-object '*) tee "$RUNNER_TEMP/release.json" >/dev/null; printf '%s\n' "$base" ;;
              ' mktree ') printf '%s\n' "$base" ;;
              *' commit-tree '*) [[ " $* " == *" -p $base "* ]] || return 1
                printf '%s\n' "$commit" ;;
              ' ls-remote --exit-code '*' refs/heads/main ')
                printf '%s\trefs/heads/main\n' "${MAIN_SHA:-$GITHUB_SHA}" ;;
              *' push '*)
                [[ " $* " == *" $commit:refs/heads/deploy/image "* && "$*" != *--force* ]] || return 1
                printf '%s %s refs/heads/deploy/image %s\n' "$commit" "$commit" "${REMOTE_HEAD:-$base}" |
                  "$PWD/pre-push" || return 1
                printf 'PUSH '; jq -c . "$RUNNER_TEMP/release.json" ;;
              ' ls-remote --exit-code '*' refs/heads/deploy/image ')
                printf '%s\trefs/heads/deploy/image\n' "${READBACK:-$commit}" ;;
              *) return 99 ;;
            esac
          }
        '''
        previous = json.dumps({'sourceSha': 'd' * 40, 'imageDigest': 'sha256:' + 'e' * 64})
        cases = [
            ('happy path', {}, 0, True),
            ('older run', {'MAIN_SHA': 'f' * 40}, 0, False),
            ('duplicate SHA even with a different digest',
             {'PREVIOUS': json.dumps({'sourceSha': SHA, 'imageDigest': 'sha256:' + 'f' * 64})}, 0, False),
            ('invalid digest', {'IMAGE_DIGEST': DIGEST + '\n'}, 1, False),
            ('invalid release', {'PREVIOUS': '{}'}, 1, False),
            ('unexpected file mode or paths', {'TREE': '120000 release.json'}, 1, False),
            ('branch moved or disappeared', {'REMOTE_HEAD': '0' * 40}, 1, False),
            ('readback mismatch', {'READBACK': '0' * 40}, 1, True),
        ]
        for name, env, code, pushed in cases:
            with self.subTest(name=name):
                result, _ = self.run_step(job['steps'][0]['run'], git, **({'PREVIOUS': previous} | env))
                self.assertEqual(result.returncode, code, result.stderr)
                lines = [line.removeprefix('PUSH ') for line in result.stdout.splitlines()
                         if line.startswith('PUSH ')]
                self.assertEqual([json.loads(line) for line in lines],
                                 [{'sourceSha': SHA, 'imageDigest': DIGEST}] if pushed else [])
