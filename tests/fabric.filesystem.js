'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const settings = require('../settings/test');

const Actor = require('../types/actor');
const Filesystem = require('../types/filesystem');
const Message = require('../types/message');

describe('@fabric/core/types/filesystem', function () {
  describe('Filesystem', function () {
    let filesystem;
    let testDir;

    beforeEach(function () {
      // Create or clear the test directory
      testDir = path.join('./stores/test');
      if (fs.existsSync(testDir)) {
        // Clear the directory if it exists
        fs.readdirSync(testDir).forEach(file => {
          fs.unlinkSync(path.join(testDir, file));
        });
      } else {
        // Create the directory if it doesn't exist
        fs.mkdirSync(testDir, { recursive: true });
      }
      filesystem = new Filesystem({ path: testDir });
    });

    afterEach(function () {
      // Clean up the temporary directory
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('refuses to stage a directory that contains this filesystem', async function () {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-fs-'));
      const source = path.join(parent, 'source');
      const root = path.join(source, 'store');
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(source, 'a.txt'), 'alpha');
      const filesystem = new Filesystem({ path: root });
      await filesystem.start();
      assert.throws(() => filesystem.stage(source), /contains this filesystem/);
      assert.strictEqual(fs.existsSync(path.join(root, 'source', 'store', 'source')), false);
      fs.rmSync(parent, { recursive: true, force: true });
    });

    it('drops a leaf it cannot read', async function () {
      await filesystem.start();
      fs.writeFileSync(path.join(testDir, 'locked.txt'), 'secret');
      const realOpen = fs.openSync;
      fs.openSync = () => { throw new Error('denied'); };
      try {
        assert.deepStrictEqual(filesystem.leaves, []);
      } finally {
        fs.openSync = realOpen;
      }
    });

    it('is available from @fabric/core', function () {
      assert.equal(Filesystem instanceof Function, true);
    });

    it('can smoothly create a new filesystem', function () {
      const filesystem = new Filesystem();
      assert.ok(filesystem);
      assert.ok(filesystem.id);
    });

    it('can import a local filesystem', async function () {
      const filesystem = new Filesystem({
        path: './tests/fixtures/filesystem'
      });

      await filesystem.start();

      assert.ok(filesystem);
      assert.ok(filesystem.id);

      // Files by SHA256 hash of their contents
      assert.deepEqual(filesystem.hashes, [
        '2b882d11abd2cb19c60e9b48579db250e8da111531e5ed62931fa2e7a9c5f002'
      ]);

      assert.deepEqual(filesystem.files, [
        'SAMPLE.md'
      ]);

      assert.deepEqual(filesystem.leaves, [
        '820c5b07868efb05ebe438d36f7586fa48e5de2985dff5e1622738c44dc103ec'
      ]);
    });

    it('can publish to a local filesystem', async function () {
      const actor = new Actor({ name: 'Satoshi Nakamoto' });
      const filesystem = new Filesystem({
        path: testDir
      });

      await filesystem.start();

      // Publish files
      await filesystem.publish('author.txt', actor.state.name);
      await filesystem.publish('author.json', JSON.stringify(actor.export(), null, 2));
      await filesystem.publish('actor.json', JSON.stringify(actor.generic, null, 2));

      assert.ok(filesystem);
      assert.ok(filesystem.id);

      // Files by SHA256 hash of their contents
      assert.deepEqual(filesystem.hashes, [
        '06aacc11fde688e1da1f0143ef9071cfb6b415898b0956dfe5c204de2fc4cdb7',
        'cb9756da594c06bddc1487bfb1a6fea17285733abc3229ac7ac33c29d3162748',
        'a0dc65ffca799873cbea0ac274015b9526505daaaed385155425f7337704883e'
      ]);

      assert.deepEqual(filesystem.files, [
        'actor.json',
        'author.json',
        'author.txt'
      ]);

      assert.deepEqual(filesystem.leaves, [
        'f033b0e2f278b9bc0f9162277b5b69184ff044bfe649c86b83ee780092afff51',
        '0fd41456625d26d13683a73cb4e69d38ac502a43c42191ea4ba2fe342233b683',
        'cbe1ebec919cbcb3ee28bf4fed8a8166c2a4aaa594204ac182dec1b1344a95b3'
      ]);

      // Ensure all files are written and synced
      await filesystem.sync();

      // Additional content verification
      const authorTxt = fs.readFileSync(path.join(testDir, 'author.txt'), 'utf8');
      assert.strictEqual(authorTxt, 'Satoshi Nakamoto');

      const authorJson = JSON.parse(fs.readFileSync(path.join(testDir, 'author.json'), 'utf8'));
      assert.strictEqual(authorJson.object.name, 'Satoshi Nakamoto');

      const actorJson = JSON.parse(fs.readFileSync(path.join(testDir, 'actor.json'), 'utf8'));
      assert.strictEqual(actorJson.object.name, 'Satoshi Nakamoto');
    });

    it('publish does not retain document bodies in memory', async function () {
      await filesystem.start();
      for (let i = 0; i < 20; i++) {
        await filesystem.publish('blob-' + i + '.txt', 'payload-' + i);
      }
      assert.deepStrictEqual(Object.keys(filesystem.documents), []);
      assert.strictEqual(fs.existsSync(path.join(testDir, 'blob-19.txt')), true);
      assert.ok(filesystem.files.includes('blob-19.txt'));
    });

    it('writeFile/readFile refuse a final-component symlink (O_NOFOLLOW)', async function () {
      await filesystem.start();
      const outside = path.join(os.tmpdir(), 'fabric-fs-nofollow-' + process.pid + '.txt');
      const linkName = 'symlink-escape.txt';
      const linkPath = path.join(testDir, linkName);
      fs.writeFileSync(outside, 'outside-target');
      try {
        fs.symlinkSync(outside, linkPath);
        assert.strictEqual(filesystem.readFile(linkName), null);
        assert.strictEqual(filesystem.writeFile(linkName, 'overwrite'), false);
        assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'outside-target');
        assert.strictEqual(filesystem.delete(linkName), true);
        assert.strictEqual(fs.existsSync(linkPath), false);
        assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'outside-target');
      } finally {
        if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
        if (fs.existsSync(outside)) fs.unlinkSync(outside);
      }
    });

    it('writeFile/readFile/delete refuse paths that escape the store root', async function () {
      await filesystem.start();
      const probe = path.resolve(testDir, '..', 'filesystem-escape-probe.txt');
      try {
        if (fs.existsSync(probe)) fs.unlinkSync(probe);
        assert.strictEqual(filesystem.writeFile('../filesystem-escape-probe.txt', 'escaped'), false);
        assert.strictEqual(fs.existsSync(probe), false);
        assert.strictEqual(filesystem.readFile('../filesystem-escape-probe.txt'), null);
        fs.writeFileSync(probe, 'outside');
        assert.strictEqual(filesystem.delete('../filesystem-escape-probe.txt'), false);
        assert.strictEqual(fs.readFileSync(probe, 'utf8'), 'outside');
        await assert.rejects(
          () => filesystem.publish('../filesystem-escape-probe.txt', 'escaped'),
          /Could not publish/
        );
      } finally {
        if (fs.existsSync(probe)) fs.unlinkSync(probe);
      }
    });

    it('tracks the store-relative name when publish is given an absolute path', async function () {
      await filesystem.start();
      const abs = path.join(path.resolve(testDir), 'abs-note.txt');
      await filesystem.publish(abs, 'payload');
      assert.ok(filesystem.files.includes('abs-note.txt'));
      assert.ok(!filesystem.files.some((name) => name === 'Users' || name === 'home'));
      assert.strictEqual(fs.readFileSync(path.join(testDir, 'abs-note.txt'), 'utf8'), 'payload');
    });

    it('publish fails closed when writeFile returns false', async function () {
      await filesystem.start();
      const originalWrite = filesystem.writeFile;
      filesystem.writeFile = function () { return false; };
      try {
        await assert.rejects(
          () => filesystem.publish('missing.txt', 'payload'),
          /Could not publish missing\.txt/
        );
        assert.ok(!filesystem.files.includes('missing.txt'));
        assert.strictEqual(fs.existsSync(path.join(testDir, 'missing.txt')), false);
      } finally {
        filesystem.writeFile = originalWrite;
      }
    });

    it('can delete from a local filesystem', async function () {
      const actor = new Actor({ name: 'Satoshi Nakamoto' });
      const filesystem = new Filesystem({
        path: testDir
      });

      await filesystem.start();

      await filesystem.publish('accident.txt', actor.state.name);
      const created = fs.existsSync(path.join(testDir, 'accident.txt'));
      filesystem.delete('accident.txt');
      const deleted = !fs.existsSync(path.join(testDir, 'accident.txt'));

      assert.ok(filesystem);
      assert.ok(filesystem.id);
      assert.ok(created);
      assert.ok(deleted);
    });

    it('can handle file operations with subdirectories', async function () {
      const filesystem = new Filesystem({
        path: testDir
      });

      await filesystem.start();

      // Test writing to a subdirectory
      const result = filesystem.writeFile('subdir/test.txt', 'Hello, World!');
      assert.strictEqual(result, true);
      assert.strictEqual(fs.existsSync(path.join(testDir, 'subdir/test.txt')), true);

      // Test reading from a subdirectory
      const content = filesystem.readFile('subdir/test.txt');
      assert.strictEqual(content.toString(), 'Hello, World!');

      // Test deleting from a subdirectory
      filesystem.delete('subdir/test.txt');
      assert.strictEqual(fs.existsSync(path.join(testDir, 'subdir/test.txt')), false);
    });

    it('can handle file watching', async function () {
      const filesystem = new Filesystem({
        path: testDir
      });

      await filesystem.start();

      let fileUpdateEvent = null;
      filesystem.on('file:update', (event) => {
        fileUpdateEvent = event;
      });

      // Create a file and verify event
      filesystem.writeFile('test.txt', 'Hello, World!');
      assert.ok(fileUpdateEvent);
      assert.strictEqual(fileUpdateEvent.name, 'test.txt');
      assert.strictEqual(fileUpdateEvent.type, 'change');
    });

    it('can handle file synchronization', async function () {
      const filesystem = new Filesystem({
        path: testDir
      });

      await filesystem.start();

      // Create a file directly on disk
      fs.writeFileSync(path.join(testDir, 'test.txt'), 'Hello, World!');

      // Sync and verify the file is detected
      await filesystem.sync();
      assert.deepStrictEqual(filesystem.files, ['test.txt']);
    });

    it('can handle other file trees', async function () {
      const filesystem = new Filesystem({ path: testDir });
      await filesystem.start();

      // Define test files
      const files = {
        'README.md': '# Project Documentation',
        'index.js': 'console.log("Hello, World!");',
        'config.json': JSON.stringify({ debug: true, port: 8080 }, null, 2),
        'package.json': JSON.stringify({ name: 'test-project', version: '1.0.0' }, null, 2)
      };

      // Publish each file
      for (const [name, content] of Object.entries(files)) {
        await filesystem.publish(name, content);
      }

      // Sync to ensure all files are registered
      await filesystem.sync();

      // Verify files exist
      for (const [name, content] of Object.entries(files)) {
        assert.ok(fs.existsSync(path.join(testDir, name)));
        const fileContent = fs.readFileSync(path.join(testDir, name), 'utf8');
        assert.strictEqual(fileContent, content);
      }

      // Verify filesystem state
      for (const name of Object.keys(files)) {
        assert.ok(filesystem.files.includes(name));
      }

      // Verify hashes are generated correctly
      const hashes = filesystem.hashes;
      assert.ok(hashes.length === Object.keys(files).length);
      assert.ok(hashes.every(hash => typeof hash === 'string' && hash.length === 64));

      // Verify leaves are generated correctly
      const leaves = filesystem.leaves;
      assert.ok(leaves.length === Object.keys(files).length);
      assert.ok(leaves.every(leaf => typeof leaf === 'string' && leaf.length === 64));
    });

    it('commits event documents and reloads them through History', async function () {
      const History = require('../types/history');
      const Datastore = require('../types/datastore');
      await filesystem.start();
      filesystem._state.documents = { evt: { type: 'HistoryEvent' } };
      filesystem._log = ['evt'];
      filesystem.commit();
      assert.strictEqual(fs.existsSync(path.join(testDir, '.fabric', 'STATE.json')), false);
      const text = fs.readFileSync(path.join(testDir, '.fabric', 'STATE'), 'utf8').trim();
      const message = Message.fromBuffer(Buffer.from(text, 'hex'));
      const fields = message.toFields();
      assert.ok(fields);
      assert.ok(Buffer.isBuffer(fields.eventLog));
      const again = new Filesystem({ path: testDir });
      await again.start();
      assert.strictEqual(again._state.documents.evt.type, 'HistoryEvent');
      assert.deepStrictEqual(again._log, ['evt']);

      const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history-'));
      const history = new History({ path: dir });
      const published = [];
      history.publish = async (name) => { published.push(name); return true; };
      await history.acceptEvent({ kind: 'a' });
      await history.acceptEvent({ kind: 'b' });
      assert.strictEqual(published.length, 2);
      assert.notStrictEqual(published[0], published[1]);
      assert.strictEqual(history.writeFile('note.txt', Buffer.from('hello')), true);
      history._state.content = history._state.content || {};
      history._state.content.files = ['note.txt'];
      const files = await history._syncFiles();
      assert.strictEqual(Buffer.from(files['note.txt'].content).toString(), 'hello');
      assert.strictEqual(files['note.txt'].hash.length, 64);
      history._syncFiles = async () => { throw new Error('disk'); };
      await history.start();
      assert.strictEqual(history._state.status, 'ERROR');
      assert.strictEqual(history._state.notices.length, 1);
      fs.rmSync(dir, { recursive: true, force: true });

      const datastore = new Datastore({ persistent: false });
      assert.ok(datastore.ledger);
      assert.ok(datastore.ping());
    });

    it('ignores a JSON state file and reloads events from the state message', async function () {
      const legacyDir = path.join(testDir, '.fabric');
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacy = {
        files: [],
        documents: { A: { type: 'HistoryEvent', object: { content: 'a' } } },
        log: ['A']
      };
      fs.writeFileSync(path.join(legacyDir, 'STATE'), Buffer.from(JSON.stringify(legacy)).toString('hex'));
      await filesystem.start();
      assert.strictEqual(filesystem._state.documents.A, undefined);
      filesystem._state.documents = { A: { type: 'HistoryEvent', object: { content: 'a' } } };
      filesystem._log = ['A'];
      await filesystem.acceptEvent('b');
      assert.strictEqual(filesystem._log.length, 2);
      filesystem.commit();
      const again = new Filesystem({ path: testDir });
      await again.start();
      assert.strictEqual(again._state.documents.A.type, 'HistoryEvent');
      assert.strictEqual(again._state.documents.A.object.content, 'a');
      assert.strictEqual(again._log.length, 2);
      assert.strictEqual(again._state.content.documents, undefined);
    });
  });
});
