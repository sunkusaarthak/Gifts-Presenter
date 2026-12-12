import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rmdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';

const [executable, ...appArgs] = process.argv.slice(2);
assert(executable, 'Pass the packaged application executable');
const profile = await mkdtemp(join(tmpdir(), 'gifts-desktop-smoke-'));
const app = spawn(resolve(executable), [
  ...appArgs,
  `--user-data-dir=${profile}`,
  '--remote-debugging-port=0',
  '--enable-logging=stderr',
], { stdio: ['ignore', 'inherit', 'pipe'] });

const exited = new Promise((resolve) => app.once('close', resolve));
let launchError;
let logs = '';
app.on('error', (error) => { launchError = error; });
app.stderr.setEncoding('utf8').on('data', (chunk) => {
  process.stderr.write(chunk);
  logs += chunk;
});

async function waitFor(label, check) {
  console.log(`Checking ${label}`);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    assert(app.exitCode === null && app.signalCode === null,
      `Application exited while waiting for ${label} (code ${app.exitCode}, signal ${app.signalCode})`);
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function rendererCommand(target, method, params, timeoutMs = 30_000, whileAttached) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const detail = params.expression?.trim().slice(0, 160) ?? method;
    const timeout = setTimeout(() => finish(new Error(`Renderer timed out after ${timeoutMs}ms: ${detail}`)), timeoutMs);
    function finish(error, value) {
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error);
      else resolve(value);
    }
    socket.addEventListener('open', () => socket.send(JSON.stringify({
      id: 1,
      method, params,
    })), { once: true });
    socket.addEventListener('error', () => finish(new Error('Could not connect to the application renderer')), { once: true });
    socket.addEventListener('message', async ({ data }) => {
      const response = JSON.parse(data);
      if (response.id !== 1) return;
      const exception = response.result?.exceptionDetails;
      const failure = response.error?.message ?? exception?.exception?.description ?? exception?.text;
      try {
        if (failure) throw new Error(failure);
        if (whileAttached) await whileAttached();
        finish(null, response.result);
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function evaluate(target, expression, timeoutMs) {
  const response = await rendererCommand(target, 'Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, userGesture: true,
  }, timeoutMs);
  return response.result.value;
}

async function sampleAudiencePicture(audience) {
  const { data } = await rendererCommand(audience, 'Page.captureScreenshot', { format: 'png' });
  return evaluate(audience, `(async () => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + ${JSON.stringify(data)};
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const slide = document.querySelector('[data-audience-slide]').getBoundingClientRect();
    return [0.25, 0.75].map((fraction) => {
      const x = (slide.left + slide.width * fraction) * image.width / innerWidth;
      const y = (slide.top + slide.height * 0.25) * image.height / innerHeight;
      return Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
    });
  })()`);
}

try {
  const endpoint = await waitFor('Chromium debugging to start', () => (
    logs.match(/DevTools listening on ws:\/\/(127\.0\.0\.1:\d+)\//)?.[1]
  ));
  async function findWindow(search, excludeId) {
    const response = await fetch(`http://${endpoint}/json/list`, { signal: AbortSignal.timeout(5_000) });
    const targets = await response.json();
    return targets.find((target) => {
      const url = new URL(target.url);
      return target.id !== excludeId && target.webSocketDebuggerUrl && target.type === 'page' && url.protocol === 'file:' &&
        url.pathname.endsWith('/dist/index.html') && url.search === search;
    });
  }

  const editor = await waitFor('the main window', () => findWindow(''));
  const info = await waitFor('the main UI and preload bridge', () => evaluate(editor, `
    document.querySelector('img[alt="Gifts Presenter Logo"]') && window.satsangAPI?.getPlatformInfo()
  `));
  assert.equal(info.platform, process.platform);
  assert.equal(info.powerSaveActive, true);
  assert.equal(await realpath(info.userDataDir), await realpath(join(profile, 'satsang-presenter')));
  assert.deepEqual(await evaluate(editor, 'window.satsangAPI.listSongs()'), []);

  await evaluate(editor, `document.querySelector('button[title="Expand Song Library (Ctrl+B)"]')?.click()`);
  await waitFor('the Load Demo control', () => evaluate(editor, `
    (() => {
      const button = document.querySelector('button[title="Load sample demo bhajan package (.zip)"]');
      if (!button) return false;
      button.click();
      return true;
    })()
  `));
  const song = await waitFor('a demo song to be imported', () => evaluate(editor, `
    window.satsangAPI.listSongs().then((songs) => songs[0])
  `));
  await waitFor('the demo song in the library', () => evaluate(editor, `
    document.body?.innerText.includes(${JSON.stringify(song.title)})
  `));
  const audioPath = song.audioPath.split('/').map(encodeURIComponent).join('/');
  const audioUrl = `satsang-media://local/${audioPath}`;
  console.log('Decoding bundled demo audio');
  const duration = await evaluate(editor, `
    (async () => {
      const response = await fetch(${JSON.stringify(audioUrl)});
      if (!response.ok) throw new Error('Demo audio request failed: ' + response.status);
      const decoder = new OfflineAudioContext(1, 1, 44100);
      const decoded = await decoder.decodeAudioData(await response.arrayBuffer());
      return decoded.duration;
    })()
  `, 90_000);
  assert(duration > 0, 'Bundled demo audio should decode');

  const originalSongs = await evaluate(editor, 'window.satsangAPI.listSongs()');
  const invalidBackup = new JSZip();
  invalidBackup.file('project.json', JSON.stringify({ songs: [{ ...song, audioPath: 'missing.mp3' }] }));
  const invalidBackupPath = join(profile, 'invalid-backup.zip');
  await writeFile(invalidBackupPath, await invalidBackup.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(evaluate(editor, `window.satsangAPI.importProject(${JSON.stringify(invalidBackupPath)})`), /missing audio/);
  assert.deepEqual(await evaluate(editor, 'window.satsangAPI.listSongs()'), originalSongs);

  await evaluate(editor, `Promise.all([
    window.satsangAPI.saveSong(${JSON.stringify({ ...song, globalOffsetSeconds: -2 })}),
    window.satsangAPI.saveSong(${JSON.stringify({ ...song, globalOffsetSeconds: 2 })})
  ])`);
  const updatedSong = await evaluate(editor, `window.satsangAPI.listSongs().then((songs) => songs.find((song) => song.id === ${JSON.stringify(song.id)}))`);
  assert.equal(updatedSong.globalOffsetSeconds, 2);

  const marker = 'Gifts Presenter smoke-test lyrics';
  const payload = {
    isPresenting: true,
    isBlank: false,
    isMusicInterlude: false,
    isPreviewFallback: false,
    songId: song.id,
    songTitle: song.title,
    styleConfig: song.styleConfig,
    activeLine: { id: 'smoke-line', index: 0, startTime: 0, endTime: 10, text: marker },
  };
  const displays = await evaluate(editor, 'window.satsangAPI.getDisplays()');
  if (appArgs.length === 0) {
    const helper = join(dirname(resolve(executable)), process.platform === 'win32' ? 'display-mirroring.exe' : 'display-mirroring');
    const nativeStatus = execFileSync(helper, { encoding: 'utf8', timeout: 5000 }).trim();
    assert(['mirrored', 'independent', 'unknown'].includes(nativeStatus), 'Native display query must return a known status');
    assert(displays.every((display) => display.mirrorStatus === nativeStatus), 'Renderer must receive the native mirroring status');
    console.log('Packaged display query:', nativeStatus);
  }
  assert(displays.length > 0, 'Electron could not find the runner display');
  const presentation = await evaluate(editor, `window.satsangAPI.startPresentation(${JSON.stringify(payload)})`);
  assert.equal(presentation.isPreviewFallback, displays.every((display) => display.isConsoleDisplay));
  const audience = await waitFor('the audience window', () => findWindow('?window=output'));
  await waitFor('the lyric on the audience output', () => evaluate(audience, `
    document.body?.innerText.includes(${JSON.stringify(marker)})
  `));
  const nextLine = 'Gifts Presenter smoke-test next line';
  const nextPayload = { ...payload, activeLine: { ...payload.activeLine, text: nextLine } };
  await evaluate(editor, `window.satsangAPI.syncPresentation(${JSON.stringify(nextPayload)})`);
  await waitFor('the next lyric on the audience output', () => evaluate(audience, `
    document.body?.innerText.includes(${JSON.stringify(nextLine)})
  `));
  const picPath = `songs/${song.id}/projector test चित्र.png`;
  const testImage = await evaluate(editor, `(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 80, 90);
    ctx.fillStyle = '#0000ff';
    ctx.fillRect(80, 0, 80, 90);
    return canvas.toDataURL('image/png').split(',')[1];
  })()`);
  await writeFile(join(info.userDataDir, picPath), Buffer.from(testImage, 'base64'));
  const picture = {
    ...nextPayload,
    styleConfig: { ...song.styleConfig, backgroundType: 'image', backgroundSrc: picPath, backdropDim: 0 },
  };
  await evaluate(editor, `window.satsangAPI.syncPresentation(${JSON.stringify(picture)})`);
  await waitFor('the decoded projector picture and completed transition', () => evaluate(audience, `
    (() => {
      const img = document.querySelector('img');
      if (!img?.naturalWidth || img.parentElement.getAnimations().length) return false;
      const slide = img.getBoundingClientRect();
      const line = document.querySelector('.animate-slide-line');
      return line && Math.abs(slide.height - innerHeight) < 1 &&
        Math.abs(slide.width - innerWidth) < 1 &&
        Math.abs(parseFloat(getComputedStyle(line).fontSize) - Math.min(slide.width, slide.height * 16 / 9) * ${picture.styleConfig.fontSizeVw} / 100) < 1 &&
        getComputedStyle(img.parentElement).opacity === '1';
    })()
  `));
  // Exercise the actual audience renderer at common projector sizes and in portrait.
  for (const [width, height] of [[1024, 768], [1280, 800], [1920, 720], [720, 1280]]) {
    await rendererCommand(audience, 'Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    }, 60_000, () => waitFor(`audience output filling ${width}×${height}`, () => evaluate(audience, `
      (() => {
        const rect = document.querySelector('[data-audience-slide] img').getBoundingClientRect();
        return rect.x === 0 && rect.y === 0 && rect.width === ${width} && rect.height === ${height};
      })()
    `)));
  }
  const refreshed = await evaluate(editor, 'window.satsangAPI.refreshDisplays()');
  assert(refreshed.some((display) => display.isConsoleDisplay));
  assert.equal((await findWindow('?window=output')).id, audience.id, 'Refresh should preserve an unchanged live window');
  const [left, right] = await sampleAudiencePicture(audience);
  assert(left[0] > 220 && left[1] < 40 && left[2] < 40, 'Left side of the projected image should be red');
  assert(right[2] > 220 && right[0] < 40 && right[1] < 40, 'Right side of the projected image should be blue');
  const updated = await evaluate(audience, 'window.satsangAPI.getLatestPresentation()');
  assert.equal(updated.isPreviewFallback, presentation.isPreviewFallback);

  await evaluate(editor, 'window.satsangAPI.openNewWindow()');
  const otherProject = await waitFor('a second project window', () => findWindow('', editor.id));
  await waitFor('the second window preload', () => evaluate(otherProject, 'Boolean(window.satsangAPI)'));
  // Exercise manual import separately from the bundled Load Demo shortcut.
  const downloadedZip = join(profile, 'Downloaded demo.gifts.zip');
  const fixture = new JSZip();
  const projectJson = JSON.stringify({ songs: [{ ...song, audioPath: 'audio/demo.mp3' }] });
  const demoAudio = await readFile(join(info.userDataDir, song.audioPath));
  fixture.file('project.json', projectJson);
  fixture.file('audio/demo.mp3', demoAudio);
  await writeFile(downloadedZip, await fixture.generateAsync({ type: 'nodebuffer' }));
  const extracted = join(profile, 'Downloaded demo.gifts');
  await mkdir(join(extracted, 'audio'), { recursive: true });
  await writeFile(join(extracted, 'project.json'), projectJson);
  await writeFile(join(extracted, 'audio', 'demo.mp3'), demoAudio);
  for (const source of [downloadedZip, extracted, join(extracted, 'project.json')]) {
    const imported = await evaluate(otherProject, `window.satsangAPI.importProject(${JSON.stringify(source)})`);
    assert.equal(imported.importedCount, 1);
    assert(imported.songs.some((entry) => entry.title === song.title));
  }
  await assert.rejects(evaluate(otherProject, `window.satsangAPI.startPresentation(${JSON.stringify(payload)})`), /another project window/);
  await assert.rejects(evaluate(otherProject, 'window.satsangAPI.stopPresentation()'), /its project window/);
  await evaluate(otherProject, `window.satsangAPI.syncPresentation(${JSON.stringify(payload)})`);
  assert.equal((await evaluate(otherProject, 'window.satsangAPI.getLatestPresentation()')).activeLine.text, nextLine);
  await evaluate(editor, 'window.satsangAPI.stopPresentation()');
  await waitFor('the audience window to close', async () => !(await findWindow('?window=output')));

  async function clickButton(label) {
    await waitFor(`the ${label} button`, () => evaluate(editor, `
      (() => {
        const button = [...document.querySelectorAll('button')].find((item) =>
          !item.disabled && item.textContent.trim().replace(/\\s+/g, ' ').includes(${JSON.stringify(label)}));
        if (!button) return false;
        button.click();
        return true;
      })()
    `));
  }

  await clickButton('Raw Lyrics Studio');
  await waitFor('the raw lyrics editor', () => evaluate(editor, `
    (() => {
      const field = document.querySelector('textarea');
      if (!field) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'Unverified smoke lyric');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
  `));
  await clickButton('Apply 1 Lines to Timeline');
  const drafts = await evaluate(editor, `JSON.parse(localStorage.getItem('gifts-presenter-sync-drafts-v1'))`);
  const [draftSongId] = Object.keys(drafts);
  assert.equal(drafts[draftSongId].rawLyrics, 'Unverified smoke lyric');
  await clickButton('Stage Console');
  await clickButton('Sync Studio');
  await clickButton('Start Presentation');
  await waitFor('the timing draft choice', () => evaluate(editor, `document.body.innerText.includes('Use your timing draft?')`));
  const songFile = join(info.userDataDir, 'songs', draftSongId, 'song.json');
  const originalSongFile = `${songFile}.smoke-original`;
  await rename(songFile, originalSongFile);
  try {
    await mkdir(songFile);
    await clickButton('Save draft and present');
    await waitFor('the save failure notice', () => evaluate(editor, `document.body.innerText.includes('Song save failed.')`));
    assert.equal(await findWindow('?window=output'), undefined);
    assert.deepEqual(await evaluate(editor, `JSON.parse(localStorage.getItem('gifts-presenter-sync-drafts-v1'))`), drafts);
  } finally {
    await rmdir(songFile).catch(() => {});
    await rename(originalSongFile, songFile);
  }
  await clickButton('Use saved timings');
  const live = await waitFor('the live audience window', () => findWindow('?window=output'));
  await waitFor('the live audience slide', () => evaluate(live, `Boolean(document.querySelector('[data-audience-slide]'))`));
  await rendererCommand(live, 'Emulation.setDeviceMetricsOverride', {
    width: 1024, height: 768, deviceScaleFactor: 1, mobile: false,
  }, 60_000, () => waitFor('console mirror matching the 4:3 audience picture', () => evaluate(editor, `
    (() => {
      const rect = document.querySelector('[data-projector-mirror]')?.getBoundingClientRect();
      return rect?.height > 0 && Math.abs(rect.width - rect.height * 4 / 3) < 1;
    })()
  `)));
  const pressBlank = () => evaluate(editor, `window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', key: 'b' }))`);
  await pressBlank();
  await waitFor('a black audience picture', () => evaluate(live, `
    getComputedStyle(document.elementFromPoint(innerWidth / 2, innerHeight / 2)).backgroundColor === 'rgb(0, 0, 0)' &&
      window.satsangAPI.getLatestPresentation().then((state) => state.isBlank)
  `));
  assert.deepEqual(await sampleAudiencePicture(live), [[0, 0, 0], [0, 0, 0]]);
  await pressBlank();
  await waitFor('the restored presentation', () => evaluate(live, `
    window.satsangAPI.getLatestPresentation().then((state) => !state.isBlank)
  `));
  await clickButton('Reduce stage effects');
  await waitFor('reduced effects on the audience output', () => evaluate(live, `
    window.satsangAPI?.getLatestPresentation().then((state) => state?.styleConfig.musicAnimation === 'none')
  `));
  await clickButton('Restore stage effects');
  await clickButton('Replay (R)');
  await waitFor('the saved lyric during audio playback', () => evaluate(live, `
    window.satsangAPI?.getLatestPresentation().then((state) =>
      state?.isPlaying && state.activeLine?.text && state.activeLine.text !== 'Unverified smoke lyric')
  `));
  await clickButton('PAUSE (Space)');
  await waitFor('the paused playback state', () => evaluate(live, `
    window.satsangAPI.getLatestPresentation().then((state) => state?.isPlaying === false)
  `));
  await clickButton('Stop Presentation');
  await waitFor('the live audience window to close', async () => !(await findWindow('?window=output')));
  console.log('Desktop smoke test passed: playback and lyrics, draft protection, window ownership, concurrent saves, and invalid backup rejection.');
} finally {
  if (app.exitCode === null && app.signalCode === null) {
    app.kill('SIGKILL');
  }
  const ac = new AbortController();
  await Promise.race([exited, delay(5_000, undefined, { signal: ac.signal }).catch(() => {})]);
  ac.abort();
  app.stderr?.destroy();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
