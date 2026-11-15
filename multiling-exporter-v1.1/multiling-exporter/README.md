# Multiling Cloud Dataset Exporter

A Chrome extension that exports language data from [multiling.cloud](https://multiling.cloud) as machine-learning-ready datasets: text in JSONL / CSV, translation pairs, chat-format pairs, Hugging Face `audiofolder` metadata, and the audio recordings themselves.

It reads the same public JSON API the website uses (`lob.bangla.gov.bd`), so no login or scraping of HTML is involved.

## Features

- Export one or many languages in a single run (42 languages available)
- Three content types: directed sentences, spontaneous speech, dictionary words, plus a combined "full archive"
- Output formats: JSONL, CSV, translation pairs (Bangla ↔ English), chat / instruction JSONL, ASR `metadata.jsonl`
- Audio download with readable file names taken from the sentence text (`I eat rice.mp3`)
- Tidy folder layout, created automatically: `multilingual/<language>/audio/`
- Handles the server's rate limit (HTTP 429) by slowing down and retrying
- Resumable audio downloads and a "Stop & save partial" button

## Installation

The extension is not on the Chrome Web Store; load it unpacked.

1. Download this repository (Code → Download ZIP, then unzip) or clone it:
   ```
   git clone https://github.com/matnos-lab-git/Multiling-Cloud-Dataset-Exporter.git
   ```
2. Open `chrome://extensions` in Chrome (or any Chromium browser such as Edge or Brave).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the folder that contains `manifest.json`.

To update later, replace the files and press the reload icon on the extension's card.

## Usage

1. Click the extension icon in the toolbar. The exporter opens in its own tab.
   If you click it while on a `multiling.cloud/languages/<slug>` page, that language is ticked for you.
2. **Languages** – tick one or more. They are exported one after another.
3. **Content** – choose directed sentences, spontaneous speech and/or dictionary words.
   With more than one ticked you also get a combined `full_archive` file.
4. **Output formats** – tick the formats you want. Tick **Download audio** to get the recordings.
5. **Audio file names** – choose what each recording is named after:
   English sentence (default), Bangla sentence, IPA transcription, or record id.
6. **Save location**
   - **A folder I choose (recommended)** – you are asked for a folder once and it is remembered.
     Chrome does not allow picking the Downloads folder itself, so pick or create a folder inside it
     (for example `Downloads/datasets`) or anywhere else.
   - **Browser Downloads folder** – no prompt; files go to `Downloads/multilingual/`.
7. Click **Start export** and keep the tab open until the status line says _Done_.

Other buttons:

- **Audio only** – downloads just the recordings, reusing the last scrape of each ticked language.
  With a chosen folder, files that already exist are skipped, so this also resumes an interrupted download.
- **Stop & save partial** – stops the run and saves what has been collected so far.

## Output

```
multilingual/
├── assamese/
│   ├── assamese_directed_jsonl.jsonl
│   ├── assamese_spontaneous_jsonl.jsonl
│   ├── assamese_dictionary_jsonl.jsonl
│   ├── assamese_full_archive_jsonl.jsonl
│   ├── assamese_full_archive_translation.jsonl
│   ├── metadata.jsonl
│   └── audio/
│       ├── I eat rice.mp3
│       └── I eat rice (4812).mp3
└── marma/
    └── ...
```

File names follow `<language>_<content>_<format>`. CSV and chat files appear only if those formats are ticked.

### Record fields (JSONL / CSV)

| Field                                                | Meaning                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| `id`                                                 | Record id on the site                                             |
| `language`                                           | Language slug, e.g. `marma`                                       |
| `category`                                           | `directed`, `spontaneous` or `dictionary`                         |
| `topic_id`, `topic`, `topic_native`, `topic_english` | Topic the record belongs to                                       |
| `bangla`                                             | The sentence in Bangla                                            |
| `english`                                            | The sentence in English                                           |
| `ipa`                                                | IPA transcription of the sentence as spoken in the language       |
| `audio_url`                                          | Original recording URL                                            |
| `audio_file`                                         | Path of the downloaded recording, relative to the language folder |
| `collector`, `district`                              | Collection details, when the site provides them                   |

### Other formats

- **`metadata.jsonl`** – Hugging Face `audiofolder` metadata (`file_name`, `transcription`, `bangla`, `english`, …).
  Load a language folder directly:
  ```python
  from datasets import load_dataset
  ds = load_dataset("audiofolder", data_dir="multilingual/marma")
  ```
- **`*_translation.jsonl`** – `{id, bn, en, ipa, language, category}` for records that have both Bangla and English.
- **`*_chat.jsonl`** – `{"messages": [...]}` pairs for instruction tuning (Bangla → English, Bangla → IPA).

### Audio file names

- Named after the chosen text. If it is empty for a record, the next available one is used:
  English → Bangla → IPA → record id.
- Characters that are not allowed in file names (`\ / : * ? " < > | ~`) are replaced by a space,
  so "What is this?" becomes `What is this.mp3`. Names are cut at 80 characters.
- When two recordings have the same sentence, the later one gets its record id added: `I eat rice (4812).mp3`.
- The `audio_file` field always holds the exact name, so every recording can be matched back to its text.
- Choose the naming option before the first export. Changing it later downloads the audio again
  under the new names and leaves the old files in place.

## Troubleshooting

| Problem                                                      | What to do                                                                                                                        |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Audio lands outside the language folder or gets random names | Another extension (often a download manager) is taking over downloads. Use **A folder I choose** as the save location.            |
| "Rate limited (429)" in the status line                      | Normal. The exporter waits and continues by itself.                                                                               |
| Some audio files failed                                      | Run **Audio only** again; only missing files are fetched when using a chosen folder. The log lists the files that failed and why. |
| The folder prompt refuses my Downloads folder                | Chrome blocks the Downloads folder itself. Pick or create a sub-folder.                                                           |
| Export seems slow                                            | Requests are sent one at a time on purpose, to stay within the server's rate limit.                                               |

## Project files

| File                          | Purpose                                                 |
| ----------------------------- | ------------------------------------------------------- |
| `manifest.json`               | Extension manifest (Manifest V3)                        |
| `background.js`               | Opens the exporter tab when the toolbar icon is clicked |
| `scraper.html`, `scraper.css` | Exporter page                                           |
| `scraper.js`                  | Fetching, formatting, naming and saving                 |
| `languages.js`                | Language list (name, slug, API id)                      |

## Data and licence notice

The data belongs to its original publishers. Check the terms and licence of multiling.cloud before training models on the data or redistributing it, and credit the source in any work that uses it. The exporter sends requests slowly; please keep it that way.
