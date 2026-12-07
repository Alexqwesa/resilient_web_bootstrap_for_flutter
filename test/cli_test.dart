import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:test/test.dart';

void main() {
  test('install writes generic managed web files and state', () async {
    final project = await _createFlutterProject();
    addTearDown(() => project.deleteSync(recursive: true));

    final result = await _runCli(project, ['install']);
    expect(result.exitCode, 0, reason: result.stderr.toString());

    final index = File(
      p.join(project.path, 'web', 'index.html'),
    ).readAsStringSync();
    expect(index, contains('Flutter App'));
    expect(index, contains('flutter-bootstrap-token'));
    expect(index, isNot(contains('vsp')));
    expect(index, isNot(contains('svodka')));

    expect(
      File(p.join(project.path, 'resilient_bootstrap.yaml')).existsSync(),
      isTrue,
    );
    expect(
      File(
        p.join(project.path, '.resilient_web_bootstrap', 'installed.json'),
      ).existsSync(),
      isTrue,
    );
    final psScript = File(
      p.join(project.path, 'tool', 'build_resilient_web.ps1'),
    ).readAsStringSync();
    expect(psScript, contains('build @args'));

    final shScript = File(
      p.join(project.path, 'tool', 'build_resilient_web.sh'),
    ).readAsStringSync();
    expect(shScript, contains(r'build "$@"'));
  });

  test(
    'package preserves independent releases and rejects duplicate version IDs',
    () async {
      final project = await _createFlutterProject();
      addTearDown(() => project.deleteSync(recursive: true));
      _writeBuildOutput(project);
      final image = File(
        p.join(project.path, 'build', 'web', 'assets', 'image.png'),
      );
      image.writeAsStringSync('image bytes');
      final out = Directory(p.join(project.path, 'build', 'web_hardened'));
      for (final id in ['A', 'B', 'C']) {
        final result = await _runCli(project, ['package', '--version', id]);
        expect(result.exitCode, 0, reason: result.stderr.toString());
        final manifest =
            jsonDecode(File(p.join(out.path, 'latest.json')).readAsStringSync())
                as Map;
        expect(manifest['version'], id);
      }
      expect(
        File(
          p.join(out.path, 'version', 'A', 'assets', 'image.png'),
        ).existsSync(),
        isTrue,
      );
      expect(
        File(
          p.join(out.path, 'version', 'B', 'assets', 'image.png'),
        ).existsSync(),
        isTrue,
      );
      expect(
        File(
          p.join(out.path, 'version', 'C', 'assets', 'image.png'),
        ).existsSync(),
        isTrue,
      );
      expect(
        File(p.join(out.path, 'version', 'A', 'main.dart.js')).existsSync(),
        isTrue,
      );
      final duplicate = await _runCli(project, ['package', '--version', 'A']);
      expect(duplicate.exitCode, isNot(0));
      final manifest =
          jsonDecode(File(p.join(out.path, 'latest.json')).readAsStringSync())
              as Map;
      expect(manifest['version'], 'C');
    },
  );

  test('package creates versioned output and manifest hashes', () async {
    final project = await _createFlutterProject();
    addTearDown(() => project.deleteSync(recursive: true));

    var result = await _runCli(project, ['install']);
    expect(result.exitCode, 0, reason: result.stderr.toString());

    _writeBuildOutput(project);
    result = await _runCli(project, ['package', '--version', '202605281200']);
    expect(result.exitCode, 0, reason: result.stderr.toString());

    final out = Directory(p.join(project.path, 'build', 'web_hardened'));
    final versionDir = Directory(p.join(out.path, 'version', '202605281200'));
    expect(File(p.join(out.path, 'index.html')).existsSync(), isTrue);
    expect(File(p.join(out.path, 'latest.json')).existsSync(), isTrue);
    expect(
      File(p.join(out.path, 'robots.txt')).readAsStringSync(),
      contains('User-agent: *'),
    );
    expect(
      File(p.join(out.path, 'sitemap.xml')).readAsStringSync(),
      contains('<urlset'),
    );
    expect(
      File(p.join(out.path, 'status.json')).readAsStringSync(),
      contains('"hold"'),
    );
    expect(
      File(p.join(versionDir.path, 'main.dart.js.gz')).existsSync(),
      isTrue,
    );
    expect(
      File(p.join(versionDir.path, 'flutter_bootstrap.js.gz')).existsSync(),
      isTrue,
    );

    final manifest =
        jsonDecode(File(p.join(out.path, 'latest.json')).readAsStringSync())
            as Map;
    expect(manifest['version'], '202605281200');
    expect(manifest['base'], '/version/202605281200/');
    expect(manifest['assetBase'], '/version/202605281200/');
    expect(DateTime.parse(manifest['createdAt'] as String).isUtc, isTrue);

    final files = (manifest['files'] as List).cast<Map>();
    final main = files.singleWhere((file) => file['path'] == 'main.dart.js');
    expect(files.any((file) => file['path'] == 'robots.txt'), isFalse);
    expect(files.any((file) => file['path'] == 'sitemap.xml'), isFalse);
    expect(files.any((file) => file['path'] == 'status.json'), isFalse);
    expect(main['gzPath'], 'main.dart.js.gz');
    expect(
      main['gzSize'],
      isA<int>().having((value) => value, 'value', greaterThan(0)),
    );
    expect(
      main['gzSha256'],
      isA<String>().having((value) => value.length, 'length', 64),
    );
  });

  test(
    'package defaults version to local timestamp and supports hard update',
    () async {
      final project = await _createFlutterProject();
      addTearDown(() => project.deleteSync(recursive: true));

      var result = await _runCli(project, ['install']);
      expect(result.exitCode, 0, reason: result.stderr.toString());

      _writeBuildOutput(project);
      result = await _runCli(project, ['package', '--hard-update', '--force']);
      expect(result.exitCode, 0, reason: result.stderr.toString());

      final manifest =
          jsonDecode(
                File(
                  p.join(project.path, 'build', 'web_hardened', 'latest.json'),
                ).readAsStringSync(),
              )
              as Map;

      expect(manifest['version'], matches(RegExp(r'^\d{14}$')));
      expect(manifest['hardUpdate'], isTrue);
    },
  );

  test(
    'deprecated package --force has no effect; update check delay is configurable',
    () async {
      final project = await _createFlutterProject();
      addTearDown(() => project.deleteSync(recursive: true));
      final out = p.join(project.path, 'build', 'web_hardened');
      Map readLatest() =>
          jsonDecode(File(p.join(out, 'latest.json')).readAsStringSync())
              as Map;

      _writeBuildOutput(project);
      var result = await _runCli(project, ['package', '--version', 'A']);
      expect(result.exitCode, 0, reason: result.stderr.toString());
      expect(readLatest()['hardUpdate'], isNull);
      expect(readLatest()['updateCheckDelaySeconds'], 5);
      expect(readLatest()['downloadConcurrency'], 2);

      File(p.join(project.path, 'resilient_bootstrap.yaml')).writeAsStringSync(
        'bootstrap:\n  updateCheckDelaySeconds: 0\n  downloadConcurrency: 1\n',
      );
      result = await _runCli(project, ['package', '--version', 'B', '--force']);
      expect(result.exitCode, 0, reason: result.stderr.toString());
      expect(result.stderr, contains('deprecated'));
      expect(readLatest()['version'], 'B');
      expect(readLatest()['hardUpdate'], isNull);
      expect(readLatest()['updateCheckDelaySeconds'], 0);
      expect(readLatest()['downloadConcurrency'], 1);
    },
  );
}

Future<Directory> _createFlutterProject() async {
  final project = await Directory.systemTemp.createTemp(
    'resilient_bootstrap_test_',
  );
  File(p.join(project.path, 'pubspec.yaml')).writeAsStringSync('''
name: fixture_app
environment:
  sdk: ">=3.10.0 <4.0.0"
dependencies:
  flutter:
    sdk: flutter
flutter:
  uses-material-design: true
''');
  return project;
}

Future<ProcessResult> _runCli(Directory project, List<String> args) {
  return Process.run(Platform.resolvedExecutable, [
    'run',
    'bin/resilient_bootstrap.dart',
    '--project',
    project.path,
    ...args,
  ], workingDirectory: Directory.current.path);
}

void _writeBuildOutput(Directory project) {
  final root = Directory(p.join(project.path, 'build', 'web'))
    ..createSync(recursive: true);
  File(p.join(root.path, 'flutter_bootstrap.js')).writeAsStringSync('''
const BOOT_MANIFEST = window.__FLUTTER_MANIFEST__;
const BUILD_BASE = '/';
const ENGINE_CONFIG = {assetBase: BUILD_BASE,};
''');
  File(
    p.join(root.path, 'main.dart.js'),
  ).writeAsStringSync('console.log("main");');
  File(
    p.join(root.path, 'main_module.bootstrap.js'),
  ).writeAsStringSync('console.log("module");');
  File(p.join(root.path, 'robots.txt')).writeAsStringSync('User-agent: *\n');
  File(p.join(root.path, 'sitemap.xml')).writeAsStringSync(
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>',
  );
  File(
    p.join(root.path, 'status.json'),
  ).writeAsStringSync('{"loading":"","hold":"","after":""}\n');

  final assets = Directory(p.join(root.path, 'assets'))
    ..createSync(recursive: true);
  File(p.join(assets.path, 'AssetManifest.json')).writeAsStringSync('{}');
  File(p.join(assets.path, 'FontManifest.json')).writeAsStringSync('[]');

  final canvaskit = Directory(p.join(root.path, 'canvaskit'))
    ..createSync(recursive: true);
  File(
    p.join(canvaskit.path, 'canvaskit.js'),
  ).writeAsStringSync('console.log("ck");');
  File(
    p.join(canvaskit.path, 'canvaskit.wasm'),
  ).writeAsBytesSync(List<int>.generate(64, (i) => i));
}
