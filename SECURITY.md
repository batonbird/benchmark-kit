# Security

Found a way this kit could leak something private, run something it should not, or be tricked into publishing a file? Please tell us privately first.

Email batonbird.kudos028@passinbox.com with what you found and how to repeat it. Please don't put it in a public issue. One person looks after this project, so a reply may take a few days.

What is already known:

- The kit runs code that an AI model wrote, on your computer. The temporary folder it uses is not a sandbox. See the warning in [README.md](README.md).
- The checks on result files catch mistakes and simple tampering. They can't catch a careful fake.
