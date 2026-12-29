# zsh-mcp: instalace

Díky zsh-mcp může běžný chat v Claude Desktop spouštět příkazy přímo na tvém
Macu, v opravdovém zsh i s tvými aliasy. Vestavěný bash v chatu běží
v kontejneru a na Mac nevidí.

## Potřebuješ to?

- **Programování a příkazy:** stačí Claude Code nebo záložka Code v Claude
  Desktop. Vlastní shell už mají.
- **Práce se soubory:** stačí v chatu **+** › **Add folder**.
- **Správa Macu z běžného chatu:** na to je zsh-mcp.

## Než začneš

**Claude tím získá na Macu stejný přístup, jaký máš ty v terminálu.** Žádný
kontejner ani omezení na složky. Může číst, měnit i mazat všechno, na co má tvůj
účet práva, včetně SSH klíčů a připojených disků.

- Než příkaz schválíš, přečti si ho. U `execute_command` nedávej
  **Always allow**.
- Seznam zakázaných příkazů chytá jen nejhorší nehody, třeba `rm -rf ~`. Není to
  zabezpečení.
- Dávej pozor, když Claude ve stejném chatu čte weby nebo e-maily. Text v nich se
  ho může pokusit přimět, aby něco spustil.

## Instalace

Potřebuješ jen Node a git. Zsh instalovat nemusíš, je součástí každého Macu. Je
jedno, jaký terminál nebo shell používáš, jen aliasy z bash nebo fish se
nenačtou.

1. Ověř, že máš Node 20 nebo novější. Pokud ne, nainstaluj ho přes
   `brew install node`.

   ```sh
   node --version
   ```

2. Stáhni projekt a otestuj ho:

   ```sh
   git clone https://github.com/JendaT/zsh-mcp.git ~/Projects/MCP/zsh-mcp
   cd ~/Projects/MCP/zsh-mcp
   npm ci
   npm test
   ```

   Test trvá necelou minutu a na konci má být `All passed`.

3. Vypiš si řádek do konfigurace, rovnou se správnými cestami:

   ```sh
   printf '"zsh": { "command": "%s", "args": ["%s/dist/index.js"] }\n' "$(command -v node)" "$PWD"
   ```

   Pokud cesta k `node` obsahuje `.nvm`, použij radši `/opt/homebrew/bin/node`
   (z `brew install node`). Jinak se server rozbije, až přepneš verzi.

4. V Claude Desktop otevři Settings › Desktop app › **Manage** vedle Extensions ›
   Local MCP servers › **Edit config**. Otevři soubor
   `claude_desktop_config.json` v editoru a vlož řádek dovnitř `mcpServers`.
   Zbytek souboru nech, jak je:

   ```json
   {
     "mcpServers": {
       "zsh": { "command": "/opt/homebrew/bin/node", "args": ["/Users/TY/Projects/MCP/zsh-mcp/dist/index.js"] }
     }
   }
   ```

   Pokud už `mcpServers` v souboru je, jen do něj přidej `zsh` a odděl položky
   čárkou.

5. Ukonči Claude Desktop přes ⌘Q a znovu ho otevři. Zavřít okno nestačí.

6. Vyzkoušej to v novém chatu: „Spusť `sw_vers` přes zsh tool.“ Claude si řekne
   o povolení a vypíše verzi macOS.

## Když to nefunguje

| Problém | Co zkusit |
|---|---|
| Server v seznamu není | Chyba v JSON, nejčastěji čárka. Kvůli ní se nenačte žádný server ze souboru. |
| Stav **Failed** | Klikni na server a pak na **View logs**. Většinou nesedí cesta k `node` nebo k `dist/index.js`. |
| Server běží, ale chat ho nepoužívá | Zkontroluj přepínač v chatu pod **+**. Claude Desktop musí být na Macu spuštěný. |
| Claude hlásí, že nemá k počítači přístup | Settings › Desktop app › **Allow Claude access to this computer**. Přepínač nemají všechny Macy. |
| Příkaz skončil s kódem 126 | Zastavil ho seznam zakázaných příkazů. Pokud ho opravdu chceš, spusť ho sám v terminálu. |

## Aktualizace a odinstalace

**Aktualizace**, potom restartuj Claude Desktop:

```sh
cd ~/Projects/MCP/zsh-mcp && git pull && npm ci && npm test
```

**Odinstalace:** smaž `zsh` z `claude_desktop_config.json`, restartuj Claude
Desktop a smaž složku projektu.
