# Letting the bot write to your airline's Google Sheet

By default the bot only **reads** the schedule sheet. With write-back on, pilots can do these from Discord and
the sheet follows:

| A pilot… | The bot writes… |
|---|---|
| reserves a flight | their name into the **Pilot** cell of that flight's row |
| gives the flight back (or an admin frees it) | clears that cell, but only if it still holds the name the bot wrote |
| presses **Complete** and confirms | their name into **Pilot** if the cell was empty, and ticks **Flight Completed** |
| tells the bot `name <their name>` in a DM | changes the name the bot wrote on their open flights |
| stands by as a flight's backup (**Backup pilot**) | their name into the **Backup Pilot** cell of that flight's row, if the sheet has that column and the flight has one leg |
| stands down, or the pilot gives the flight back, or an admin frees it | clears the Backup Pilot cell, but only if it still holds the name the bot wrote |
| flies a flight as its backup, in the pilot's place (FsHub shows it) | their name into the **Pilot** cell in place of the pilot's (only if it still holds the name the bot wrote for the pilot, or is empty), ticks **Flight Completed**, and clears their name from **Backup Pilot** (if it is still the name the bot wrote), in one write |
| the **Flight numbers** tab of the settings page is on | the flight's number into an **empty** *Flight Number* cell, for every flight in the sheet, past ones included (never over anything already there) |

Once an hour the bot also goes back over the backups already down for flights and writes in any that never reached the sheet.

**FsHub IDs.** If the schedule has a column headed **FsHub ID** (or *Pilot ID*, *Pilot FsHub ID*), the bot writes the pilot's FsHub ID in it, on the same row, whenever it writes their name in
**Pilot**; a column headed **Backup FsHub ID** (or *Backup Pilot ID*) takes the backup's. On the **Ferry Flights** tab the column is headed **ID**. The ID is a plain number, never part of the name.
It goes in with the name and comes out with it, follows a change of name or FsHub ID, and is left empty where the bot doesn't know the pilot's ID. Once an hour, and when it ticks a flight, the
bot fills an *empty* ID cell beside a name it wrote earlier, and it never replaces an ID that is already there. It never adds these columns: add them to your sheet if you want them, and a sheet
without them is written as before. If your sheet fills one of these columns itself with a formula (an `ARRAYFORMULA` beside the first row, or a formula on each row), the bot leaves the whole
column to the sheet and writes the name with no ID.

It never writes anywhere else: no other cell, no other tab (the "Pilot Info" tab is never read or written), no
formatting (apart from giving a *Distance (NM)* cell a plain number format when it was formatted as a date or money, so a distance shows as a distance). Before every write it reads the tab again and finds the flight's row by its route and date, so
inserting or sorting rows is safe. If the sheet already names someone else (as pilot, or as backup), or already shows the flight
completed or cancelled, the bot refuses and tells the pilot, rather than overwriting.

Writing needs a **Google service account**: a robot Google account that the sheet's owner shares the sheet
with. Neither the bot nor its developer can create one for you, and nobody should hand out their own Google
password for this. It takes about ten minutes and is free.

## 1. Create the service account (once)

Whoever runs the bot does this, signed in to any Google account.

1. Go to <https://console.cloud.google.com/> and create a project (any name, e.g. "Flight panel bot").
2. **APIs & Services → Library**, search for **Google Sheets API**, and press **Enable**.
3. **APIs & Services → Credentials → Create credentials → Service account.** Give it a name and finish
   (it needs no roles).
4. Open the service account, then **Keys → Add key → Create new key → JSON.** A `.json` file downloads. This is
   the bot's key: **anyone holding it can edit every sheet shared with the account.** Keep it out of shared
   folders, chats and screenshots.
5. Note the account's address. It looks like `flight-bot@your-project.iam.gserviceaccount.com`, and is also the
   `client_email` field in the file.

## 2. Tell the bot where the key is

Put the file somewhere only you can read, e.g. `F:\Claude Projects\AeroconomyBot\secrets\google-key.json`, and add
this line to `.env`:

```
GOOGLE_SERVICE_ACCOUNT_FILE=secrets/google-key.json
```

Restart the bot. It logs `Google Sheets write-back is available` and the address to share with. (If the path
or file is wrong it says so and stops, rather than quietly running without it.)

## 3. Share the sheet with it (the sheet's owner does this)

Open the schedule sheet → **Share** → add the service account's address → role **Editor** → untick "Notify
people" → **Share**. A *Viewer* is not enough. The bot never asks for any other permission, and the owner can
take it away at any time by removing that address.

## 4. Check it

On the bot's settings page (tray icon, **Open settings**), open the **Google Sheet** tab, paste the sheet's address and press **Link the sheet** (or open the **Sheet write-back** tab and press **Apply** with the box empty, if it's already linked). You should see
**✅ Write-back is on.** If it says it can't open the sheet, the share in step 3 is missing or the address is
wrong. In the **Sheet write-back** tab, choosing **Off** and pressing **Apply** switches writing off for a panel while keeping the reading.

**Try it on a copy first.** Make a copy of the sheet (File → Make a copy), share the copy with the service
account, link the copy to a test panel, and reserve and complete a flight. Check the Pilot cell and the box in
the copy before pointing a real panel at the real sheet.

## Good to know

- **Names.** The bot writes the pilot's server nickname the first time (their Discord name if they have none).
  If the sheet uses another name for them (it often matches an in-game name that payroll formulas look up), they
  DM the bot `name Alex Smith` once and it uses that from then on, including on flights already in the sheet.
- **One leg per row.** Write-back applies to flights that are a single row with a single leg, which is how the
  schedule sheet is laid out. A flight with several legs has to be ticked in the sheet by hand.
- **If Google can't be reached,** a reservation still stands in Discord and the pilot is told it isn't in the
  sheet yet. A *completion* is not recorded at all in that case, so the bot and the sheet never disagree.
- **The sheet is the record.** If someone types a different name into a flight's Pilot cell, the bot leaves it
  alone and shows both. If an admin unticks *Flight Completed*, the flight reopens on the next hourly read
  (ten minutes of grace is given right after a pilot completes one, since the sheet can lag).
- **Demo mode never writes to a real sheet** unless `AEROBOT_DEMO_WRITEBACK=1` is set, and then only to a sheet
  shared with the service account.
- **Names are stored as plain text.** Whatever a pilot's name contains, the bot writes it as text, so it can't
  be turned into a formula in your sheet.
- **Revoking.** Remove the service account's address from the sheet's sharing, or delete the key in Google
  Cloud, and writing stops at once.
