# Turning on the Hosted proofs workflow

[`hosted-proofs.yml`](hosted-proofs.yml) in this folder is the `Hosted proofs` workflow, complete and ready. It is kept here as a plain file, where it does nothing, until a maintainer who may change workflow files moves it into place:

```sh
git mv native/proof/hosted/workflow/hosted-proofs.yml .github/workflows/hosted-proofs.yml
git commit -m "Turn on the Hosted proofs workflow"
git push
```

Move it as it is. The file names its final place in its own trigger, and nothing in it needs to change.

After that it starts by itself when a pull request changes something under `native/proof/hosted` or the workflow file. To see the probe's first report without waiting for such a pull request, start it once by hand: `gh workflow run "Hosted proofs"`, or the Run workflow button on its page under Actions.

What it may do is said at the top of the file and in [the proofs' README](../../README.md#hosted-runner): it reads the repository, runs `native/proof/hosted/run.sh` on a disposable hosted macOS runner and keeps one folder of results. It holds no secret and no write permission.

Once the file is in place this folder holds only this note, and the note can go.
