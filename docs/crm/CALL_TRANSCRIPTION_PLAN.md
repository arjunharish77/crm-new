# Call transcripts and summaries: plan and test results

Status: **planned; models tested on a laptop 30 Dec 2026; building not approved, no CRM code written.** Part of [telephony](modules/telephony.md).

This repository can be read by others: never put names, phone numbers, recordings or transcript text from real calls in here.

## What the owner wants (30 Dec 2026)

- A transcript and a summary for calls that were completed and have talk time.
- No running cost, without giving up transcription quality. Accuracy matters more than speed.
- Volume now: 3 to 4 hours of calls, growing slowly. Mostly Hinglish and English, some regional languages.
- MCUBE can't send the two sides of a call as separate tracks, so the speakers have to be told apart from one track.
- Words are never given to a speaker on invented times or unproven guesses.
- No change to the CRM until the owner says so.

## Models tested

All run on the owner's Mac (M1, 16 GB). Nothing is sent to an outside service.

| Job | Model | Where it stands |
|---|---|---|
| Text | Indic-Transcribe Flex (Bodhan AI / AI4Bharat), "mixed" writing: Hindi in Devanagari, English words in Latin letters | Chosen as the main model |
| Who speaks | pyannote community-1 | Usable, mistakes near a change of speaker |
| Summary | Qwen 3.5 4B through Ollama 0.40.26, thinking off | Chosen for now; right outcome on the three calls tried with the final rules, details still go wrong |
| Summary, first try | Qwen 2.5 7B | Not good enough for longer Hinglish calls |

## Test of 30 Dec 2026: five real calls, 826 seconds together

The results were judged by reading the texts and comparing runs. **Nobody has checked them against the audio yet**, so there is no error rate.

**Text**
- Reads well in Hinglish and English. Some names and unclear phrases are wrong.
- Half precision (fp16) instead of full: 2 words different out of about 2,150 in four calls, about twice as fast, about 3.7 GB of graphics memory instead of 5.6 GB. Use it.
- Language setting `hi` for Hindi, Hinglish and English calls. With `en` the two Hinglish calls came out in Latin letters, took longer, and one passage of the longest call was made up.
- Automatic language choice can't be trusted, even limited to 12 languages: an accented English call was taken for Telugu and a Hindi call for Urdu. A regional language has to be set, for example by team or campaign.
- Everything in Latin letters (`romanised`) works too, but is slower (5 to 7 times real time instead of about 10).
- Names of the agent and the customer should come from the CRM, not from the transcript.

**Speakers**
- Two people found in all five calls, with the same split whether or not the number was given.
- Word times are read from the model's own attention, without another model. They come out about 0.3 seconds late; the test corrects that with a fixed shift.
- 90 to 96% of the words fall clearly inside one person's turn. That isn't the share that is right.
- Near a change of speaker, one or two words often go to the wrong person. A tidy-up rule joins stray lines of one or two words when the main speaker didn't pause: 187 lines became 157, short stray lines 62 became 45. A first, looser version gave a customer's answer ("65" percent) to the agent, so numbers are never moved.
- Still to try: Flex's own `timestamps/` folder (its makers give 60 to 80 ms for the start of a word). It needs a download by the owner.

**Summary, Qwen 2.5 7B**
- Good on short, simple calls. Quoted facts are checked against the transcript by the test script.
- On the longest call (5½ minutes) the outcome was wrong, and 3 of 6 quotes weren't in the transcript. On another call the agent and the customer were mixed up until the script was told who the agent is.
- Rules for later: tell the model who the agent is, at most eight facts, drop every fact whose quote isn't found, and let staff correct a summary.

**Summary, Qwen 3.5 4B** (owner's yes to the download and the Ollama update, 30 Dec 2026)
- Same rules as before, all five calls: faster (20 to 34 seconds a call) and fewer mistakes, but the outcome of the longest call was still the wrong way round.
- New rules, three calls: say who made the call, ask first for the customer's decision at the end from a fixed list, with the customer's own words as proof, and make the summary agree with it. The outcome was right on all three, the longest included, and every quote was found in the transcript.
- Still wrong with the new rules: a true quote under a wrong label ("10 years" as fees), a promised call by a senior colleague left out, and one summary turned round who had called.
- So: take the caller, names and course from the CRM, show the decision with its quote, leave free "facts" out of the first version, and mark every summary as made by a computer.
- Thinking on: used its whole limit without an answer on the first call. Leave it off.
- The rules were written after seeing these calls. They need a test on calls nobody has looked at.

**Speed**

| Step | Speed |
|---|---|
| Text | about 10 times real time |
| Speakers | about 9 times real time |
| Text, word times and speakers together | about 4.7 times real time |
| Summary | Qwen 3.5 4B: about 15 to 35 seconds a call (Qwen 2.5 7B: 20 to 70) |

Four hours of calls take about 50 minutes for text and speakers and about 40 minutes for summaries with Qwen 3.5 4B. That fits in a night. An earlier batch stopped because the lid was closed: the Mac needs power, an open lid and `caffeinate`.

**Not tested:** regional languages (none of the five calls had one), and long calls above six minutes.

## Before building

1. The owner listens to two of the calls next to their texts and notes wrong words, wrong speakers, and wrong fees or dates.
2. One or two regional calls are added, with their language named.
3. The final summary rules are tried on about ten new calls.
4. The makers of Flex are asked in writing whether transcripts may be shown to clients; the licence isn't clear about raw output.
5. The recording notice for calls (B4-7) is decided; it isn't built.

## How it could work in the CRM (proposal, not approved)

- The CRM keeps a list of calls to transcribe: answered, with talk time and a recording. The Mac asks for work, sends the result back, and never touches the database itself. A call taken by a Mac that stops goes back on the list, and the same result sent twice counts once.
- The version of the models is stored with each transcript, so calls can be done again with a better one.
- `TelephonyCallLog.transcript` exists and isn't used for calls between people yet.
- A transcript can repeat a phone number or name that is hidden from somebody. It needs the same access as the recording, permission templates, masking, and it must go when a person's data is deleted.
- Doubtful lines are marked "speaker unclear". A summary is marked as made by a computer.
- One Mac is enough for now: roughly 900 minutes of talk in an eight-hour night. The CRM's server isn't suited to this work.
