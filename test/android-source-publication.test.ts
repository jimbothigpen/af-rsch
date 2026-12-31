import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const root = path.resolve(__dirname, '..');
const app = 'app/src/main';
const kt = `${app}/java/com/afrsch/android`;
const SOURCES = [
  'Dockerfile.build',
  'README.md',
  'app/build.gradle.kts',
  'app/proguard-rules.pro',
  'build.gradle.kts',
  'gradle.properties',
  'settings.gradle.kts',
  `${app}/AndroidManifest.xml`,
  ...[
    'drawable/ic_launcher_background',
    'drawable/ic_launcher_foreground',
    'mipmap-anydpi-v26/ic_launcher',
    'values/strings',
    'values/themes',
  ].map((name) => `${app}/res/${name}.xml`),
  ...[
    'MainActivity',
    'audio/VoiceAudioHelper',
    'data/AfRschClient',
    'data/Models',
    'data/SettingsStore',
    'service/ResearchForegroundService',
    'ui/components/A2UIRenderer',
    'ui/components/MarkdownAnswerView',
    'ui/components/RichVisualCards',
    'ui/screens/KnowledgeScreen',
    'ui/screens/LibraryScreen',
    'ui/screens/ResearchScreen',
    'ui/screens/SearchScreen',
    'ui/screens/SettingsScreen',
    'ui/theme/Theme',
    'viewmodel/MainViewModel',
  ].map((name) => `${kt}/${name}.kt`),
].map((file) => `android/${file}`);

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

test('the Android tree tracks exactly the reviewed source and config files', () => {
  const tracked = git('ls-files', '--', 'android').split('\n').filter(Boolean);
  expect(tracked.sort()).toEqual([...SOURCES].sort());
});

test('build output, caches and signing material stay ignored', () => {
  const excluded = [
    'android/build-output/app.apk',
    'android/.gradle/state.bin',
    'android/.kotlin/session',
    'android/build/report.txt',
    'android/app/build/outputs/app.apk',
    'android/local.properties',
    'android/.keystore-env',
    'android/app/release.jks',
    'android/app/release.keystore',
    'android/app/release.p12',
    'android/app/release.pfx',
  ];
  const ignored = excluded.filter((file) => {
    try {
      git('check-ignore', '-q', '--no-index', file);
      return true;
    } catch {
      return false;
    }
  });
  expect(ignored).toEqual(excluded);
});

test('release signing values come from the environment only', () => {
  const file = path.join(root, 'android/app/build.gradle.kts');
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((line) => line.trim());
  // Compare names only, so a regression never prints a credential.
  const envOnly = lines
    .map((line) => /^(storePassword|keyAlias|keyPassword) = System\.getenv\("AF_RSCH_[A-Z_]+"\)$/.exec(line)?.[1])
    .filter(Boolean);
  expect(envOnly).toEqual(['storePassword', 'keyAlias', 'keyPassword']);
});
