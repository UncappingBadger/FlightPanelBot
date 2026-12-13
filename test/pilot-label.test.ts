import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fshubIdOf, nameKey, plainName, sameName, SHEET_NAME_MAX, withFshubId } from '../src/services/pilotLabel.js';
import { setSheetIdOn, sheetIdOn, sheetLabel } from '../src/services/pilotNames.js';
import { makeHarness, T0, USER_A, USER_B, type Harness } from './helpers.js';

/* Made-up pilots throughout. */

describe('the FsHub ID after a name in the sheet', () => {
  it('is written as the name, a space, and the ID in brackets', () => {
    assert.equal(withFshubId('Alex Smith', 32411), 'Alex Smith (FSHub 32411)');
    assert.equal(withFshubId('  Alex Smith ', 32411), 'Alex Smith (FSHub 32411)', 'spaces at the ends do not count');
  });

  it('is left off for a pilot with no usable ID, and the name is written as it is', () => {
    for (const id of [null, undefined, 0, -5, 1.5, Number.NaN]) assert.equal(withFshubId('Alex Smith', id), 'Alex Smith', String(id));
  });

  it('never doubles: a name that carries an ID has it replaced', () => {
    assert.equal(withFshubId('Alex Smith (FSHub 111)', 32411), 'Alex Smith (FSHub 32411)');
    assert.equal(withFshubId(withFshubId('Alex Smith', 32411), 32411), 'Alex Smith (FSHub 32411)');
    assert.equal(withFshubId('Alex Smith (FSHub 111)', null), 'Alex Smith', 'and with no ID to give, the old one goes too');
  });

  it('never goes past the 40 characters the sheet is read back at, and cuts the name, not the ID', () => {
    for (const id of [7, 32411, 4_000_000_000]) {
      const label = withFshubId('x'.repeat(100), id);
      assert.ok(label.length <= SHEET_NAME_MAX, `${label.length} for ${id}`);
      assert.ok(label.endsWith(` (FSHub ${id})`), label);
      assert.equal(fshubIdOf(label), id);
    }
    assert.equal(withFshubId('x'.repeat(26), 32411).length, 40, 'a name that just fits is kept whole');
    assert.equal(withFshubId('x'.repeat(27), 32411), `${'x'.repeat(26)} (FSHub 32411)`, 'one more character is cut');
  });

  it('does not leave half of a character that takes two places, or a space before the ID', () => {
    const label = withFshubId(`a${'😀'.repeat(30)}`, 32411);
    assert.ok(label.length <= SHEET_NAME_MAX);
    assert.doesNotMatch(label, /[\ud800-\udbff](?![\udc00-\udfff])/, 'no lone first half');
    assert.doesNotMatch(label, /(?<![\ud800-\udbff])[\udc00-\udfff]/, 'no lone second half');
    assert.doesNotMatch(withFshubId(`${'x'.repeat(25)} yyyy`, 32411), / {2}\(/, 'the cut leaves no gap before the bracket');
  });

  it('is read off again: the name, and the ID', () => {
    assert.equal(plainName('Alex Smith (FSHub 32411)'), 'Alex Smith');
    assert.equal(plainName('alex smith (fshub 32411)'), 'alex smith', 'capital letters do not matter in the tag');
    assert.equal(plainName('Alex Smith'), 'Alex Smith');
    assert.equal(plainName('Sam (the pilot)'), 'Sam (the pilot)', 'other brackets are part of the name');
    assert.equal(plainName('Sam (FSHub 12) Jones'), 'Sam (FSHub 12) Jones', 'only an ID at the end is the bot\'s');
    assert.equal(plainName('(FSHub 12)'), '(FSHub 12)', 'a cell that is only the tag is not emptied');
    assert.equal(fshubIdOf('Alex Smith (FSHub 32411)'), 32411);
    assert.equal(fshubIdOf('Alex Smith'), null);
    assert.equal(fshubIdOf('(FSHub 12)'), null);
  });

  it('is ignored when names are compared: the same pilot, with or without it', () => {
    assert.ok(sameName('Alex Smith', 'Alex Smith (FSHub 32411)'));
    assert.ok(sameName('alex smith (FSHub 32411)', ' ALEX SMITH '));
    assert.ok(sameName('Alex Smith (FSHub 32411)', 'Alex Smith (FSHub 32411)'));
    assert.ok(!sameName('Alex Smith', 'Sam'));
    assert.ok(!sameName('Alex Smith (FSHub 32411)', 'Sam (FSHub 32411) x'));
    assert.equal(nameKey('Alex Smith (FSHub 32411)'), nameKey('ALEX SMITH'));
  });

  it('tells two pilots of one name apart by their IDs, and knows one pilot who has changed their name', () => {
    assert.ok(!sameName('Sam (FSHub 1)', 'Sam (FSHub 2)'), 'two people called Sam');
    assert.ok(sameName('Sam (FSHub 1)', 'Samuel (FSHub 1)'), 'one person, a new name');
  });
});

describe('which sheets get the FsHub ID, and what is written for a pilot', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(() => h.close());

  it('is on for a panel until an admin switches it off, and each panel is its own', () => {
    assert.equal(sheetIdOn(h.store, h.panel.id), true);
    setSheetIdOn(h.store, h.panel.id, false);
    assert.equal(sheetIdOn(h.store, h.panel.id), false);
    assert.equal(sheetIdOn(h.store, h.panel.id + 1), true, 'another panel is not affected');
    setSheetIdOn(h.store, h.panel.id, true);
    assert.equal(sheetIdOn(h.store, h.panel.id), true);
  });

  it("is the name and the pilot's saved ID, or the name alone where there is no ID or the panel has it off", () => {
    assert.equal(sheetLabel(h.store, h.panel, USER_A.discordId, 'Alex Smith'), 'Alex Smith', 'no ID saved');
    h.store.setPilotId(USER_A.discordId, 32411, T0);
    assert.equal(sheetLabel(h.store, h.panel, USER_A.discordId, 'Alex Smith'), 'Alex Smith (FSHub 32411)');
    assert.equal(sheetLabel(h.store, h.panel, USER_B.discordId, 'Sam'), 'Sam', "another pilot's ID is not used");
    setSheetIdOn(h.store, h.panel.id, false);
    assert.equal(sheetLabel(h.store, h.panel, USER_A.discordId, 'Alex Smith'), 'Alex Smith');
  });

  it("follows the pilot's ID when it changes", () => {
    h.store.setPilotId(USER_A.discordId, 32411, T0);
    assert.equal(sheetLabel(h.store, h.panel, USER_A.discordId, 'Alex Smith'), 'Alex Smith (FSHub 32411)');
    h.store.setPilotId(USER_A.discordId, 55, T0 + 1);
    assert.equal(sheetLabel(h.store, h.panel, USER_A.discordId, 'Alex Smith'), 'Alex Smith (FSHub 55)');
  });
});
