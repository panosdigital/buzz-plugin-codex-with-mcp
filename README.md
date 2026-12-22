# Codex with MCP

<p><img src="icon.png" alt="Codex with MCP" width="96" height="96" /></p>

Run local [Codex](https://github.com/openai/codex) agents in [Buzz](https://buzz.xyz) Desktop with the MCP servers already configured for Codex. Buzz supplies the agent identity, conversation context, and messaging tools; Codex supplies the models, account, and external MCP configuration.

Codex with MCP is an independent **panosdigital** project and is not affiliated with, sponsored by, or endorsed by OpenAI, Block, or the Buzz maintainers.

See [CHANGELOG.md](CHANGELOG.md) for release history.

## Features

- Choose local and remote Codex MCP servers per agent, keeping their configured authentication, approval policies, and tool restrictions.
- Reply through Buzz messaging and collaboration tools under the agent’s own identity and permissions.
- Choose a model and supported reasoning effort from the local Codex catalog, with per-message thinking overrides in Buzz’s composer.
- Keep separate conversations by thread or channel, with saved session bindings.
- Open live and saved Activity transcripts from an agent’s activity bubble, with expandable tool details and code formatting.
- Use **Stop** and **New session** controls, with explicit execution-access settings.
- See token usage for saved local conversations and their subagents in Buzz’s **Usage** dashboard.
- Sync model, reasoning effort, and conversation scope through Buzz; instructions use Buzz’s separate instructions artifact.

## Requirements

- **Buzz Desktop** with Plugin API 1 and harness support. Usage shows counts on builds without an owner-read check, including 1.0.5–1.0.7. Buzz 0.5 is unsupported.
- **Codex CLI** (`codex`) already installed, signed in, and available on Buzz Desktop’s PATH.

There is no dependency-install or build step. The plugin loads directly from `manifest.json`, `plugin.js`, `README.md`, and `icon.png`.

## Installation

### Install from Git

1. In Buzz Desktop, open **Settings → Plugins → Manage plugins → Add**.
2. In **Git or GitHub repository**, enter `https://github.com/panosdigital/buzz-plugin-codex-with-mcp`.
3. Leave **Branch or tag** blank to follow `main`, or enter a published tag from [GitHub Releases](https://github.com/panosdigital/buzz-plugin-codex-with-mcp/releases). Leave **Folder** blank.
4. Choose **Find**, select **Codex with MCP**, and review the process, file, and MCP access. Install and enable the plugin.
5. [Set up an agent](#set-up-an-agent).

### Install from a local folder

1. Download and extract a reviewed source archive from [GitHub Releases](https://github.com/panosdigital/buzz-plugin-codex-with-mcp/releases) containing `manifest.json`, `plugin.js`, `README.md`, and `icon.png`.
2. In Buzz Desktop, open **Settings → Plugins → Manage plugins → Add → Browse** and select that folder. **Browse** retains a reloadable source-folder link.
3. Review the process, file, and MCP grants, then install and enable the plugin.
4. [Set up an agent](#set-up-an-agent).

### Set up an agent

1. In Buzz, open **Agents → New agent**.
2. In **Harness**, choose **Codex with MCP** under **Local**.
3. Give the agent a name, choose its **Workspace** and **Instructions**, and keep **Model** and **Thinking** on Default (to inherit local Codex settings) or pick explicit values. Select **Create agent**.
4. Open the agent’s **Settings → MCP servers** and turn on the Codex servers it needs.
5. Mention the agent and ask for one read-only action through a selected server to verify the tool call and Buzz reply.

### Update

These steps apply to installations of `digital.panos.buzz-plugin-codex-with-mcp` (agent type `digital.panos.buzz-plugin-codex-with-mcp/codex-mcp`, session storage `digital.panos.buzz-plugin-codex-with-mcp/session/`). Updating preserves saved settings.

- **Git install.** Open **Codex with MCP** in **Settings → Plugins → Manage plugins** and choose **Check for updates**. To follow a different branch or tag, remove the plugin and add it again with that ref.
- **Folder install.** Replace the files in the linked source folder with the reviewed release, then open the plugin in **Manage plugins** and choose **Update**. Review any grant changes.

## Configuration

### Agent settings

- **Model** and **Thinking** set the default Codex model and reasoning effort in **Identity** settings. When you mention a Codex with MCP agent, Buzz’s composer lets you override thinking effort for its current model: ordinary messages apply the choice to the next run, and solo chats remember it until reset.
- **Instructions** give the agent standing guidance.
- **Workspace** sets the agent’s starting directory and the main write boundary in workspace-only mode. The default is `~/.buzz`; choose a narrower project directory when appropriate. Reads outside that tree, permitted temporary directories, and additional configured roots follow Codex’s effective policy.
- **Sessions** groups conversations by thread or by channel.
- **Execution access** controls command sandboxing on this device (see below).

### MCP servers

**External servers start off**, including on the first update from a version that used all enabled Codex servers automatically. In the native **MCP servers** card (available in Buzz Desktop 1.0.21), select servers under **From your Codex config**. If your build lacks the card, upgrade Buzz to choose servers. Buzz saves each agent’s choices across settings edits, reloads and plugin updates.

The card lists servers enabled in the workspace’s effective Codex configuration. Buzz matches saved choices by exact server name. A new name starts off. A removed or CLI-disabled server stays unavailable while absent or disabled. Reusing a selected name can activate its replacement, including on another device. Turn the switch off before repurposing a name.

Changes apply on the next turn, including standalone runs. No agent restart or new session is required. Active turns finish with their original servers. When Buzz pauses the list after a settings change by someone other than the owner, only the internal Buzz bridge remains available.

Use Codex to configure and authenticate servers. **Add server** can still appear in Buzz, but this plugin supports only inherited servers. It cannot read Buzz’s per-server environment or header secrets. Enabled custom entries block execution until you disable or remove them.

### Execution access

Workspace and execution access stay local to the device. Saving an explicit access choice applies when the next turn starts or resumes its saved session. The workspace-only default differs from Buzz 1.0.2’s bundled Codex harness, which uses full host access for ordinary turns.

| Execution access | Command behavior |
| --- | --- |
| **Read only** | Restricts filesystem writes. Networking and local services may also be restricted. |
| **Workspace only** *(default)* | Allows workspace and temp writes subject to Codex policy. Local services, background utilities, and access outside permitted roots may be blocked. |
| **Full host access** | Permits broad filesystem and network access for commands. |

MCP servers have their own execution and service permissions. Restricting Codex’s command sandbox does not make MCP operations read-only. Runs decline interactive approval and elicitation requests; complete authentication before using a server.

## Permissions and data handling

The manifest requests:

- **Process access:** launch the locally installed `codex app-server`.
- **Environment variables:** Buzz Desktop 1.0.22+ asks for a one-time permission review on upgrade. Set device defaults in Buzz and overrides in the agent’s **Environment variables** editor. Codex and commands it runs can read these values. Older builds hide the editor and launch without Buzz’s saved variables.
- **File access:** resolve the workspace and read files for host-authorized operations such as attachments.
- **MCP access:** serve a loopback Buzz bridge bound to the admitted agent and conversation.

Saving affects new processes. Choose **Restart agent** after editing one agent or **Restart agents** after changing device defaults to replace warm processes. Refresh the model list if it was already open.

Buzz authorizes and signs its own operations. The plugin does not pass a private Buzz signing key to Codex. Its host-bound Buzz tool catalog is approved at the Codex layer while Buzz enforces the agent’s identity and permissions. Selected servers retain their Codex approval policies, transports and tool filters. The internal server name `buzz_codex_mcp` is reserved.

The plugin stores session IDs, workspace, prompt cursor, and optional conversation label/time locally. It does not copy transcript bodies, normalized MCP configuration, or authentication headers into that store, and it operates no telemetry backend. Codex, Buzz, and connected MCP servers retain their own storage and data-handling policies; prompts, files, and tool calls may reach the configured model provider and connected services.

## Limitations and troubleshooting

- **Signed-out mentions** — Sign in with `codex login` or update your API key. Buzz 1.0.21+ can offer to resume an interrupted mention. While Buzz has mentions waiting, the plugin checks the local Codex account on focus and once a minute. A replacement key or a fresh login to the same account can look unchanged. A later successful turn from the same agent also lets Buzz offer to resume. On older builds, repeat the mention after signing in.

- **Unsupported Buzz features:** Protected agents, execution targets, voice, and Compact are unsupported.
- **Usage dashboard:** Reads indexed local Codex conversations, including archives and conversations cleared with **New session**, while Codex retains their history. Standalone Attention turns are ephemeral and have no saved usage history. Token fields omitted by Codex stay unknown.
  - Conversation titles and links appear only when Buzz confirms the owner can read the channel. Desktop builds with paged file reads process large rollouts in chunks; on builds with a 50 MB file limit, verified oversized conversations are marked incomplete and unverified ones are excluded. If the owner loses channel access while Usage stays open and a refresh reads an incomplete rollout or omits the session, Buzz Desktop’s in-memory merge can keep showing the previous title and link until a complete refresh or reload.
- **Switching harnesses:** Each harness uses separate sessions. When switching types, supported destinations carry over instructions and custom workspace paths (`~/.buzz` is shared with bundled Codex and Claude). Review settings after switching.
  - In Buzz 1.0.2, switching away from native Codex can fail during cleanup with `thread not found`. Restarting while agent work is idle and retrying **Save** before another native turn resolved an observed case.
- **Warm process reuse (Codex 0.172.0+):** Follow-ups can reuse the loaded Codex thread, external MCP sessions, and Buzz bridge for up to 5 minutes after completion (including threads saved before this update); earlier Codex versions reopen the thread in a fresh bridge each turn. The plugin keeps up to 2 idle processes (LRU eviction, max 10-minute lifetime from startup). Changes to Buzz’s tool catalog, Codex account status, effective Codex config, execution access, or model/effort reopen the saved thread in a fresh process; changing workspace requires **New session**. Run long-lived utilities under a separate service manager.
- **MCP discovery and UI:** An initial MCP tool list may be incomplete while optional servers start; discovery alone does not confirm authentication. Transcript and settings controls use host CSS roles with native HTML menus, so full visual parity with bundled controls is not guaranteed.

When reporting an issue, include the plugin version, Buzz and Codex versions, operating system, selected execution mode, and a minimal reproduction. Remove credentials and private conversation content from shared diagnostics.

## Development and verification

Use an already installed Node.js and Codex CLI with no package installation required:

```sh
npm run check
npm test
npm run smoke
```

The test suite uses Node’s built-in test runner (`node --test`). `npm run smoke` exercises Codex with local MCP fixtures and a local model stub, covering reads, publishing, approval restrictions, warm stdio and HTTP MCP reuse, MCP config changes, context updates, execution access, live and saved transcripts, and Usage reporting from a saved rollout.

## License

Original code and documentation are licensed under the [MIT License](LICENSE), copyright 2026 panosdigital.

The `displayCommand` helper was renamed and adapted from Buzz’s `shellCommand` helper, copyright 2026 Block, Inc., and retains its [Apache License 2.0](licenses/Apache-2.0.txt). See [NOTICE.md](NOTICE.md) for source and change details.

The plugin is provided **as is**, without warranty; it does not guarantee model output, tool behavior, compatibility, availability, or third-party service access. Review the access you grant and use it only with resources you are authorized to access. Product names and marks belong to their respective owners.

## Packaged licenses

The license texts below accompany the code in Buzz’s packed plugin distribution.

<details>
<summary>MIT License (panosdigital)</summary>

```text
MIT License

Copyright (c) 2026 panosdigital

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

</details>

<details>
<summary>Apache License 2.0 (adapted displayCommand helper)</summary>

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

Copyright 2026 Block, Inc.

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

</details>
