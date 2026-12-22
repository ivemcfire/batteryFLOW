# 0003: Deploy by digest, through a pull request

**Status:** accepted, 2026-12-22

**Context.** CI could apply to the cluster directly, or something in the cluster could follow a tag.

**Decision.** CI publishes images and opens a pull request in a separate GitOps repository. It changes
the image digests and the chart revision together. Argo CD applies what is merged there.

**Why.** CI holds no cluster credentials. A digest cannot be moved the way a tag can. Chart and images
cannot drift apart. Rolling back is reverting one commit.

**Cost.** A second repository, and a GitHub App allowed to open pull requests in it.
