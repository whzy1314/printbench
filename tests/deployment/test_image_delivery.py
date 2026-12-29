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
                'GITHUB_SHA': 'c' * 40, 'SOURCE_SHA': SHA, 'VERSION': '0.6.0', 'TAGGED': 'true',
                'IMAGE_DIGEST': DIGEST, 'IMAGE': 'ghcr.io/whzy1314/printbench', **env,
            })
            return result, output.read_text() if output.exists() else ''

    def test_ci_requires_successful_tests_and_publish(self):
        jobs = workflow('test')['jobs']
        self.assertIn('publish', jobs, 'CI never calls the image publisher')
        self.assertEqual(jobs['version']['needs'], 'tests')
        self.assertEqual(jobs['version']['permissions'], {'contents': 'write'})
        self.assertEqual(jobs['publish']['needs'], 'version')
        self.assertEqual(jobs['publish']['with']['source'], '${{ needs.version.outputs.source }}')
        self.assertEqual(jobs['promote']['steps'][0]['env']['SOURCE_SHA'], '${{ needs.publish.outputs.source }}')
        build = next(s for s in workflow('publish-image')['jobs']['publish']['steps'] if s.get('id') == 'build')
        self.assertIn('--build-arg "PRINTBENCH_COMMIT=$SOURCE_SHA"', build['run'])
        self.assertIn('org.opencontainers.image.version=$VERSION', build['run'])
        self.assertEqual(jobs['publish']['uses'], './.github/workflows/publish-image.yaml')
        self.assertEqual(jobs['promote']['needs'], 'publish')
        for name in ('version', 'publish', 'promote'):
            self.assertIn('success()', jobs[name]['if'])
            self.assertIn("github.event_name == 'push'", jobs[name]['if'])
            self.assertIn("github.ref == 'refs/heads/main'", jobs[name]['if'])
        self.assertEqual(workflow('test')['concurrency']['queue'], 'max')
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
            if [[ "$*" == 'rev-parse HEAD' ]]; then printf '%s\n' "$SOURCE_SHA"; return; fi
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
                if [[ ${@: -1} == "$image:$SOURCE_SHA" ]]; then
                  printf '%s\n' "${TAG_DIGEST:-$IMAGE_DIGEST}"
                elif [[ ${@: -1} == "$image:$VERSION" && "$TAGGED" == true ]]; then
                  printf '%s\n' "${VERSION_DIGEST:-$IMAGE_DIGEST}"
                else return 1; fi ;;
              'pull --platform linux/amd64')
                [[ $4 == "$image@$IMAGE_DIGEST" && -z ${PULL_FAILURE-} ]] || return 1 ;;
              'image inspect --format')
                [[ $5 == "$image@$IMAGE_DIGEST" ]] || return 1
                printf '%s %s %s\n' "${PLATFORM:-linux/amd64}" "${REVISION:-$SOURCE_SHA}" "${LABEL:-$VERSION}" ;;
              *) return 99 ;;
            esac
          }
        '''
        for invalid in ({'TAG_DIGEST': 'mismatch'}, {'VERSION_DIGEST': 'mismatch'}, {'LABEL': '0.5.0'}, {'PULL_FAILURE': 'true'},
                        {'PLATFORM': 'linux/arm64'}, {'REVISION': 'different'}):
            with self.subTest(invalid=invalid):
                result, output = self.run_step(verify['run'], docker, **invalid)
                self.assertEqual((result.returncode, output), (1, ''), result.stderr)
        result, output = self.run_step(verify['run'], docker)
        self.assertEqual((result.returncode, output), (0, f'version=0.6.0\ndigest={DIGEST}\nsource={SHA}\n'), result.stderr)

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
            ('versioned pointer', {'PREVIOUS': json.dumps(dict(json.loads(previous), version='0.5.0'))}, 0, True),
            ('invalid previous version', {'PREVIOUS': json.dumps(dict(json.loads(previous), version='0.5'))}, 1, False),
            ('invalid output version', {'VERSION': 'v1.2'}, 1, False),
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
                                 [{'version': '0.6.0', 'sourceSha': SHA, 'imageDigest': DIGEST}] if pushed else [])

    def test_version_job_tags_tested_child_and_never_changes_main(self):
        jobs = workflow('test')['jobs']
        prepare = next(s['run'] for s in jobs['tests']['steps'] if s.get('id') == 'version')
        reproduce, push = [s['run'] for s in jobs['version']['steps'] if 'run' in s]
        identity = next(s['run'] for s in workflow('publish-image')['jobs']['publish']['steps']
                        if s.get('id') == 'release')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / 'source'
            out = root / 'output'
            env = dict(PATH=os.environ['PATH'], GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1',
                       GITHUB_OUTPUT=str(out), GITHUB_ENV=str(root/'env'), GITHUB_TOKEN='test',
                       PUSH_DELETED='false', GITHUB_REPOSITORY='whzy1314/printbench',
                       GITHUB_EVENT_NAME='push', GITHUB_REF='refs/heads/main')
            repo.mkdir()

            def git(*args):
                return subprocess.check_output(['git', *args], cwd=repo, env=env, text=True).strip()

            def step(code):
                out.write_text('')
                result = subprocess.run(['bash', '-eo', 'pipefail', '-c', code], cwd=repo, env=env,
                                        capture_output=True, text=True)
                if result.returncode:
                    raise AssertionError(result.stderr or 'Step failed')
                return dict(line.split('=', 1) for line in out.read_text().splitlines())

            git('init', '-q', '--bare', '-b', 'main', str(root / 'remote'))
            git('init', '-qb', 'main')
            git('remote', 'add', 'origin', str(root / 'remote'))
            git('config', 'user.name', 'Test')
            git('config', 'user.email', 'test@example.invalid')
            for name in ('tools/version.py', 'printbench/__init__.py', 'skills/printbench/scripts/printbench/__init__.py',
                         'charts/printbench/Chart.yaml'):
                (repo/name).parent.mkdir(parents=True, exist_ok=True)
                (repo/name).write_bytes((WORKFLOWS.parents[1]/name).read_bytes())
            (repo/'releases').mkdir()
            (repo/'releases/README.md').write_text('Notes')
            git('commit', '--allow-empty', '-qm', 'initial')
            git('tag', 'v0.0.1')
            git('add', '.')
            git('commit', '-qm', 'feat: explicit version in PR')
            git('commit', '--allow-empty', '-qm', 'docs: finish release notes')
            git('push', '-q', 'origin', 'main', '--tags')

            def release():
                start = git('rev-parse', 'main')
                env['GITHUB_SHA'] = start
                git('switch', '--detach', '-q', start)
                source = step(prepare)['source']
                git('switch', '--detach', '-q', start)
                env.update(TESTED_SHA=source, SOURCE_SHA=source)
                step(reproduce)
                env['VERSION'] = (root/'env').read_text().splitlines()[-1].split('=')[1]
                self.assertEqual(step(push), {'source': source})
                self.assertEqual(git('ls-remote', 'origin', 'refs/heads/main'), start + '\trefs/heads/main')
                git('switch', '--detach', '-q', start)
                git('fetch', '-q', '--tags', 'origin')
                identity_values = step(identity)
                self.assertEqual(git('rev-parse', 'HEAD'), source)
                return source, identity_values

            explicit, first = release()
            self.assertEqual(explicit, git('rev-parse', 'main'))
            self.assertEqual(first['tagged'], 'true')
            self.assertEqual(git('rev-parse', 'v' + first['version']), explicit)
            # An annotated release tag refers to a tag object. Compare the underlying commit.
            git('tag', '-a', '-f', 'v' + first['version'], '-m', 'release', explicit)
            self.assertEqual(step(identity)['tagged'], 'true')
            git('tag', '-d', 'v' + first['version'])
            git('fetch', '-q', '--tags', 'origin')
            git('switch', '-q', 'main')
            git('commit', '--allow-empty', '-qm', 'fix: update feedback')
            git('push', '-q', 'origin', 'main')
            source, values = release()
            self.assertNotEqual(source, git('rev-parse', 'main'))
            self.assertEqual(git('rev-parse', source + '^'), git('rev-parse', 'main'))
            self.assertEqual(values['tagged'], 'true')
            tag = 'refs/tags/v' + values['version']
            self.assertEqual(git('ls-remote', 'origin', tag), source + '\t' + tag)
            self.assertEqual(release(), (source, values))
            git('switch', '-q', 'main')
            git('commit', '--allow-empty', '-qm', 'docs: update readme')
            git('push', '-q', 'origin', 'main')
            self.assertEqual(step(push), {})
            newer, docs = release()
            self.assertEqual(docs, {'version': values['version']})
            self.assertEqual(git('ls-remote', 'origin', tag), source + '\t' + tag)
            self.assertEqual(git('rev-parse', 'refs/tags/build/' + env['GITHUB_SHA']), newer)
            git('switch', '--detach', '-q', 'main')
            env['SOURCE_SHA'] = 'f' * 40
            with self.assertRaises(AssertionError):
                step(identity)
