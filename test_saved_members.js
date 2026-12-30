const assert = require('assert');
const express = require('express');
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');

const app = express();

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/officials/:id/wiki', (req, res) => {
  // A short delay verifies that a pending biography request cannot reopen the
  // popover after the save button suppresses it.
  setTimeout(() => res.json({ title: req.params.id, summary: 'Test biography.' }), 100);
});
app.get('/officials/:id/dossier', (req, res) => {
  res.json({
    member: {
      bioguideId: req.params.id,
      name: 'Saved Member',
      partyName: 'Independent',
      state: 'Test State',
      chamber: 'House of Representatives',
    },
    history: { yearsOfService: 1 },
    legislation: { sponsored: [], cosponsored: [], sponsoredCount: 0, cosponsoredCount: 0 },
  });
});
app.use(express.static(path.join(__dirname, 'docs')));

function listen(serverApp) {
  return new Promise((resolve, reject) => {
    const server = serverApp.listen(0, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

(async () => {
  const server = await listen(app);
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  let browser;

  try {
    // --no-sandbox is required on CI (GitHub Ubuntu runners have no user
    // namespace sandbox); without it Chrome fails to launch ("Code: null").
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/members.html?api=origin`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.removeItem('ygn_saved_members_v1'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.member-tile .member-save-button--tile');

    const initialUrl = page.url();
    const first = await page.$eval('.member-tile .member-save-button--tile', button => ({
      id: button.dataset.saveMemberId,
      name: button.dataset.saveMemberName,
    }));

    await page.hover('.member-tile .member-save-button--tile');
    await page.click('.member-tile .member-save-button--tile');
    await page.waitForFunction(
      id => document.querySelector(`[data-save-member-id="${id}"]`).getAttribute('aria-pressed') === 'true',
      {},
      first.id,
    );
    await new Promise(resolve => setTimeout(resolve, 175));

    assert.strictEqual(page.url(), initialUrl, 'saving from a tile must not navigate');
    assert.strictEqual(
      await page.$eval('#popover', element => element.classList.contains('visible')),
      false,
      'saving from a tile must not leave or reopen the biography popover',
    );
    assert.deepStrictEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('ygn_saved_members_v1'))),
      [first.id],
      'saved member ID should persist in localStorage',
    );

    await page.click('#members-saved-toggle');
    await page.waitForFunction(() => document.querySelectorAll('.member-tile').length === 1);
    assert.strictEqual(
      await page.$eval('#members-count', element => element.textContent.trim()),
      '1 saved member',
      'saved-only view should report its filtered count',
    );

    await page.click('.member-tile .member-save-button--tile');
    await page.waitForSelector('.saved-members-empty');
    assert.match(
      await page.$eval('.saved-members-empty p', element => element.textContent),
      /have not saved any current members/i,
      'saved-only view should explain an empty saved list',
    );

    await page.click('#saved-members-empty-action');
    await page.waitForFunction(() => document.querySelectorAll('.member-tile').length > 1);
    await page.click(`.member-save-button--tile[data-save-member-id="${first.id}"]`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`.member-save-button--tile[data-save-member-id="${first.id}"][aria-pressed="true"]`);

    await page.click(`.member-save-button--tile[data-save-member-id="${first.id}"] ~ .party-badge`);
    await page.waitForFunction(id => new URL(location.href).searchParams.get('id') === id, {}, first.id);
    const detailUrl = new URL(page.url());
    assert.strictEqual(detailUrl.searchParams.get('api'), 'origin', 'member routing should preserve ?api');
    await page.waitForSelector('.member-save-button--detail[aria-pressed="true"]');

    const beforeDetailSave = page.url();
    await page.click('.member-save-button--detail');
    assert.strictEqual(page.url(), beforeDetailSave, 'saving from the detail hero must not navigate');
    assert.deepStrictEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('ygn_saved_members_v1'))),
      [],
      'detail hero control should update the same persisted saved list',
    );

    const homePage = await browser.newPage();
    await homePage.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await homePage.waitForSelector('#home-congress-balance:not([hidden])');
    const balanceText = await homePage.$eval(
      '#home-congress-balance',
      element => element.textContent.replace(/\s+/g, ' ').trim(),
    );
    const publishedCongress = JSON.parse(fs.readFileSync(path.join(__dirname, 'docs/data/manifest.json'), 'utf8')).congress;
    assert.ok(balanceText.includes(`Who runs the ${publishedCongress}th Congress`));
    // Assert the card renders a real party breakdown for both chambers, not
    // frozen seat counts: the roster genuinely changes (deaths, resignations,
    // special elections), and hardcoding "52 Republicans" made CI fail the moment
    // a Senate seat flipped. Check shape + plausible chamber sizes instead.
    const seats = label => [...balanceText.matchAll(new RegExp(`(\\d+) ${label}`, 'g'))]
      .map(match => Number(match[1]));
    const democrats = seats('Democrats');
    const republicans = seats('Republicans');
    assert.ok(democrats.length >= 2, `expected House and Senate Democrat counts, got ${democrats}`);
    assert.ok(republicans.length >= 2, `expected House and Senate Republican counts, got ${republicans}`);
    const houseTotal = democrats[0] + republicans[0];
    const senateTotal = democrats[1] + republicans[1];
    assert.ok(houseTotal > 400 && houseTotal <= 435, `implausible House total: ${houseTotal}`);
    assert.ok(senateTotal > 90 && senateTotal <= 100, `implausible Senate total: ${senateTotal}`);

    await homePage.waitForSelector('#on-this-day:not([hidden])');
    const historyMapGap = await homePage.evaluate(() => {
      const history = document.querySelector('#on-this-day').getBoundingClientRect();
      const map = document.querySelector('#district-map').getBoundingClientRect();
      return map.top - history.bottom;
    });
    assert.ok(
      historyMapGap >= 24,
      `history banner and map heading should have breathing room (received ${historyMapGap}px)`,
    );

    // Exercise the real map UI with a future-session roster and a matching
    // Census GeoJSON response (no external API or keys needed in CI).
    const mapPage = await browser.newPage();
    let requestedDistrictUrl;
    await mapPage.setRequestInterception(true);
    mapPage.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/data/officials.json')) {
        return request.respond({ contentType: 'application/json', body: JSON.stringify({
          congress: 120, members: [
            { bioguideId: 'T000001', name: 'Example, New', state: 'Texas', district: 22, chamber: 'House of Representatives', partyName: 'Independent' },
            { bioguideId: 'S000001', name: 'Example, Senator', state: 'Texas', district: 22, chamber: 'Senate', partyName: 'Democratic' },
          ]
        }) });
      }
      if (url.hostname === 'tigerweb.geo.census.gov') {
        requestedDistrictUrl = url;
        return request.respond({ contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify({
          type: 'FeatureCollection', features: [
            { type: 'Feature', properties: { STATE: '48', CD120: '22', CDSESSN: '120', GEOID: '4822' }, geometry: { type: 'Polygon', coordinates: [[[-97,30],[-97,29],[-96,29],[-96,30],[-97,30]]] } },
            { type: 'Feature', properties: { STATE: '48', CD120: '23', CDSESSN: '120', GEOID: '4823' }, geometry: { type: 'Polygon', coordinates: [[[-99,30],[-98,30],[-98,29],[-99,29],[-99,30]]] } },
          ]
        }) });
      }
      return request.continue();
    });
    await mapPage.goto(`${baseUrl}/map.html`, { waitUntil: 'domcontentloaded' });
    await mapPage.waitForSelector('.state-shape[aria-label="Texas state map"]');
    await mapPage.$eval('.state-shape[aria-label="Texas state map"]', el => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await mapPage.waitForFunction(() => document.querySelector('#district-list').textContent.includes('New Example'));
    assert.ok(requestedDistrictUrl.pathname.endsWith('/0/query'));
    assert.ok(await mapPage.evaluate(() => congressionalDistricts.features.every(f => d3.geoArea(f) < Math.PI)));
    assert.match(requestedDistrictUrl.searchParams.get('where'), /CDSESSN='120'/);
    const list = await mapPage.$eval('#district-list', el => el.textContent);
    assert.match(list, /District 22\s+New Example \(I\)/);
    assert.match(list, /District 23\s+No verified member in roster/);
    assert.doesNotMatch(list, /Senator Example/);
    assert.match(await mapPage.$eval('[data-roster-congress]', el => el.textContent), /120th Congress/);
    assert.strictEqual(await mapPage.evaluate(() => districtNumber('00')), 0);
    assert.strictEqual(await mapPage.evaluate(() => districtNumber('98')), 0);
    assert.strictEqual(await mapPage.evaluate(() => districtNumber('')), null);
    assert.ok(await mapPage.evaluate(() => districtQueryUrl('48', 119).includes('/8/query')));
    console.log(`PASS: saved members (${first.name}, ${first.id}) and Congress rollover map`);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
