# Under attack: too much traffic from outside

**When:** the CRM or the website is slow or away, and the reason seems to be a flood of requests from outside. **Who:** the owner, over SSH on the server.

> **Status: written 1 Jan 2027, not rehearsed.** The commands were written from the compose file and the manuals of Docker and Linux. None of them was run on the server yet. Do the firewall part (§4) for the first time on a quiet day, not during an attack.

Everything is run in **bash** on the server, inside `tmux`. Every command is one line. In each new shell, set this first:

```bash
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
```

The addresses `203.0.113.7`, `203.0.113.0/24` and `2001:db8:1:2::/64` below are examples. Put the real one in their place.

**Two rules for the whole guide:**

- **SSH is never touched.** Every firewall rule here names ports 80 and 443 and nothing else. If a command you are about to run doesn't say `--dports 80,443`, stop.
- **`ufw` does not help here.** Docker opens ports 80 and 443 past `ufw`, so `ufw deny` changes nothing for the CRM. The rules go into Docker's own list, which is called `DOCKER-USER`.

## 1. Is it an attack or a fault?

1. Did somebody just deploy, or is it 02:30 to 04:00 IST (backup)? Then wait for that first.
2. Are all containers up and healthy?

   ```bash
   sudo $DC ps
   ```

3. Who is busy?

   ```bash
   sudo docker stats --no-stream
   ```

4. What does the CRM say about itself?

   ```bash
   curl -s -m 10 https://app.unnatify.com/api/health
   ```

5. How many connections are open to the web server right now?

   ```bash
   sudo nsenter -t "$(sudo docker inspect -f '{{.State.Pid}}' "$(sudo $DC ps -q caddy)")" -n ss -Htn '( sport = :443 or sport = :80 )' | wc -l
   ```

   Run this once on a normal working day and write the number here, so you know what is usual: ______

| What you see | It is probably |
|---|---|
| `caddy` and `web` very busy, many more connections than usual, lines in §2 step 2 | an attack, or one program gone wild: go to §2 |
| `postgres` busy, `web` calm, connections as usual | a fault or a heavy report: [MONITORING.md](MONITORING.md) §4 |
| a container is missing, restarting or unhealthy; connections as usual | a fault: `sudo $DC logs --tail 100 web` (or the container's name) |
| all containers calm, but nobody reaches the site, and SSH is slow too | the line to the server is full: go to §6 |
| only one person or one office has trouble | a limit for their address: §2 step 2 shows whether it is theirs |

Write down the time you started and what you saw. Save the output of steps 2, 3 and 5.

## 2. Find the busiest addresses

1. **By open connections.** The number on the left is how many connections the address has open:

   ```bash
   sudo nsenter -t "$(sudo docker inspect -f '{{.State.Pid}}' "$(sudo $DC ps -q caddy)")" -n ss -Htn '( sport = :443 or sport = :80 )' | awk '{print $5}' | sed -E 's/:[0-9]+$//; s/^\[::ffff:([0-9.]+)\]$/\1/' | sort | uniq -c | sort -rn | head -20
   ```

2. **By requests.** The CRM refuses a connection that makes too many requests in a minute without being signed in, and writes one line about it. This lists the addresses of the last 10 minutes; the number is in how many minutes each was refused:

   ```bash
   sudo $DC logs --no-log-prefix --since 10m web | grep '"msg":"signed_out_ceiling"' | grep -o '"address":"[^"]*"' | sort | uniq -c | sort -rn | head -20
   ```

   To see the whole lines, with what kind of address was called:

   ```bash
   sudo $DC logs --no-log-prefix --since 10m web | grep '"msg":"signed_out_ceiling"' | tail -20
   ```

   An address that ends in `::/64` is the whole network of one home or office (IPv6).

3. **Who is it?** Shows the owner of an address (if `whois` is missing: `sudo apt-get install -y whois`):

   ```bash
   whois 203.0.113.7 | grep -iE 'orgname|org-name|netname|descr|country|cidr|inetnum' | head -12
   ```

Before you block, think of these:

- **A college, an office or a mobile network** has hundreds of people behind one address. Many connections with few requests each are often just that.
- **Companies that send us things** (Meta, Google, the telephone provider, Amazon, payment companies). Blocking them loses messages, calls or payments. Their name shows in step 3.
- **An address that starts with `172.`, `10.` or `192.168.`** is inside the server, not a visitor. Don't block it: see §5.
- **Your own address.** This shows it: `echo $SSH_CONNECTION` (the first part). Blocking it would not end your SSH, but you couldn't open the CRM.

## 3. Block one address or a range

1. The name of the server's outer network card. It is usually `eth0`; the commands below use what this prints:

   ```bash
   IF=$(ip -o route show default | awk '{print $5; exit}'); echo "$IF"
   ```

   If it prints nothing, stop here.

2. Block one address:

   ```bash
   sudo iptables -w -I DOCKER-USER -i "$IF" -s 203.0.113.7 -p tcp -m multiport --dports 80,443 -j DROP
   ```

   Or a range (256 neighbours). A range hits innocent people more easily, so only when many addresses of one range take part:

   ```bash
   sudo iptables -w -I DOCKER-USER -i "$IF" -s 203.0.113.0/24 -p tcp -m multiport --dports 80,443 -j DROP
   ```

3. It works at once, also for connections that are open. Look at the list; the first column counts what was dropped and should grow:

   ```bash
   sudo iptables -w -L DOCKER-USER -n -v --line-numbers
   ```

4. **Take it off again:** the same command with `-D` in place of `-I`:

   ```bash
   sudo iptables -w -D DOCKER-USER -i "$IF" -s 203.0.113.7 -p tcp -m multiport --dports 80,443 -j DROP
   ```

5. **An IPv6 address** (it has colons): use `ip6tables`, block the whole `/64`, and do it in two lists, because Docker passes IPv6 on in another way:

   ```bash
   sudo ip6tables -w -I INPUT -i "$IF" -s 2001:db8:1:2::/64 -p tcp -m multiport --dports 80,443 -j DROP
   sudo ip6tables -w -I DOCKER-USER -i "$IF" -s 2001:db8:1:2::/64 -p tcp -m multiport --dports 80,443 -j DROP
   ```

   "No chain/target/match by that name" for the second one is fine: this Docker has no such list for IPv6. To take them off: the same two with `-D`.

A block is gone after the server restarts. That is on purpose: addresses change hands. Write each block and its reason down, and take it off when it is quiet, at the latest after a few days.

## 4. At most 200 open connections per address

This stops one machine from holding thousands of connections open. It doesn't help against thousands of machines (§6). It only refuses **new** connections above 200; open ones stay.

A browser needs one to six connections, so 200 is a lot. But a very large college, or a mobile operator that puts many customers behind one address, can reach it. If a client complains that pages don't open at all while others work, look at the counter (step 6) and use a higher number.

### Put it on

1. Find the network card: §3 step 1. If it isn't `eth0`, write its name in place of `eth0` in all six `Exec` lines of the next step.
2. Make the file:

   ```bash
   sudo nano /etc/systemd/system/crm-front.service
   ```

   Paste this, save with Ctrl-O and Enter, and leave with Ctrl-X. Each line that starts with `Exec` is one long line:

   ```ini
   [Unit]
   Description=At most 200 open connections per address on ports 80 and 443
   After=docker.service network-online.target
   Wants=docker.service network-online.target

   [Service]
   Type=oneshot
   RemainAfterExit=yes
   ExecStart=/usr/sbin/iptables -w -I DOCKER-USER -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 32 --connlimit-saddr -j REJECT --reject-with tcp-reset
   ExecStart=-/usr/sbin/ip6tables -w -I INPUT -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 64 --connlimit-saddr -j REJECT --reject-with tcp-reset
   ExecStart=-/usr/sbin/ip6tables -w -I DOCKER-USER -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 64 --connlimit-saddr -j REJECT --reject-with tcp-reset
   ExecStop=-/usr/sbin/iptables -w -D DOCKER-USER -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 32 --connlimit-saddr -j REJECT --reject-with tcp-reset
   ExecStop=-/usr/sbin/ip6tables -w -D INPUT -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 64 --connlimit-saddr -j REJECT --reject-with tcp-reset
   ExecStop=-/usr/sbin/ip6tables -w -D DOCKER-USER -i eth0 -p tcp --syn -m multiport --dports 80,443 -m connlimit --connlimit-above 200 --connlimit-mask 64 --connlimit-saddr -j REJECT --reject-with tcp-reset

   [Install]
   WantedBy=multi-user.target
   ```

   The name of the network card matters: without it the rule would also count what the CRM itself opens to Amazon, Meta and others.

3. Check that every rule names the two web ports. Both numbers must be 6:

   ```bash
   grep -c '^Exec' /etc/systemd/system/crm-front.service; grep -c '^Exec.*--dports 80,443' /etc/systemd/system/crm-front.service
   ```

4. Keep a second SSH window open. SSH isn't part of the rule, so this is only a habit worth having. Then set a timer that takes the rule off by itself after 10 minutes:

   ```bash
   sudo systemctl daemon-reload
   sudo systemd-run --on-active=10min --unit=crm-front-undo systemctl stop crm-front
   ```

5. Switch it on and look. `systemctl` must say `active (exited)`, and the list must have a line with `#conn src/32 > 200`:

   ```bash
   sudo systemctl start crm-front
   sudo systemctl status crm-front --no-pager
   sudo iptables -w -L DOCKER-USER -n -v --line-numbers
   ```

6. Try it. Open a **third** SSH window: it must connect as always. Open the CRM and the website in a browser. Then, from the laptop (not from the server) and best from a phone's hotspot, because for some seconds the whole office may be refused:

   ```bash
   ulimit -n 1024; python3 -c "import socket; from concurrent.futures import ThreadPoolExecutor as P; a=[socket.socket() for _ in range(260)]; [x.settimeout(5) for x in a]; r=list(P(50).map(lambda x: x.connect_ex(('app.unnatify.com',443)), a)); print(r.count(0),'open,',len(r)-r.count(0),'refused')"
   ```

   Good: about `200 open, 60 refused`. The counter in `sudo iptables -w -L DOCKER-USER -n -v` has grown. Without the rule it is `260 open, 0 refused`.

7. All well? Stop the timer, and switch the rule on for every restart of the server:

   ```bash
   sudo systemctl stop crm-front-undo.timer
   sudo systemctl enable crm-front
   ```

   If the 10 minutes are over already, run `sudo systemctl start crm-front` again.

### Take it off: one command

```bash
sudo systemctl disable --now crm-front
```

### Good to know

- **After a restart of the server:** `sudo systemctl status crm-front --no-pager` and the list in step 5. A restart of Docker alone leaves the rules in place.
- **Another number:** take it off, change `200` in all six lines, `sudo systemctl daemon-reload`, and switch it on again. Always take it off first, otherwise the old rule stays.
- **Don't install `iptables-persistent`** to keep rules. On Ubuntu it can remove `ufw`, which guards SSH, and it also stores Docker's own rules, which then get in Docker's way.

## 5. IPv6 and UDP

- **UDP 443 (HTTP/3).** The server doesn't take it: the compose file opens only TCP 443, and browsers go on with TCP. So there is nothing to limit. This must print nothing:

  ```bash
  sudo ss -Hulpn 'sport = :443'
  ```

  Should it ever be opened (`443:443/udp` in the compose file), the limit of §4 doesn't count it. In an attack, close it again.

- **Does the server have an IPv6 address of its own?** If this prints nothing, leave out everything with `ip6tables`:

  ```bash
  ip -6 -o addr show scope global dev "$IF"
  ```

- **A `172.` address with very many connections** in §2 step 1 is Docker handing over IPv6 visitors: the CRM can't tell them apart then. See who it really is, and block it as in §3 step 5:

  ```bash
  sudo ss -Htn '( sport = :443 or sport = :80 )' | awk '{print $5}' | sort | sed -E 's/:[0-9]+$//' | uniq -c | sort -rn | head -20
  ```

  If it comes back, take the server's `AAAA` entry out of the DNS. Everybody then comes over IPv4, which every visitor has.

## 6. Still slow: what to switch off first

Go down the list and stop as soon as it is better. What is switched off: write it down, and switch it on again afterwards.

1. **The one thing that is being hit.** A form: open it, turn **Accepting responses** off and press **Publish**. A portal: **Close the portal** in the menu at its top right. A voice bot: **Pause**.
2. **Your own heavy work:** pause running campaigns and call campaigns, and wait with imports, exports and large reports.
3. **A whole module**, for one or all workspaces: [OPERATIONS.md](../ops/OPERATIONS.md) §6, "Module emergency suspension". Always with `--dry-run` first.
4. **Email that an attack sets off:** the narrowest switch in [OPERATIONS.md](../ops/OPERATIONS.md) §6.1. Leave sign-in emails on.
5. **Clients' own web addresses and portals, all at once:** `TENANT_CUSTOM_DOMAINS_ENABLED=false` in `deploy/vps/.env`, then `sudo $DC up -d --no-deps web`. The CRM's own address goes on. Clients who use their own address must sign in at the CRM's.
6. **Everything.** This closes both web ports; the CRM and the website are away, the data is safe, and calls and messages that come in from providers are lost or come later:

   ```bash
   sudo $DC stop caddy
   ```

   And back:

   ```bash
   sudo $DC up -d --no-deps --no-build --pull never caddy
   ```

**Don't** restart the database or Redis, and don't deploy, to "make it go away": that makes the outage longer.

**If the line itself is full** (nothing helps, SSH is slow): no rule on the server can help, because the traffic is already there. Open a ticket with the hosting company at once: "incoming attack on this server, please filter". Give the time and the addresses of §2. Look in its control panel for a firewall or an attack protection of its own. If SSH is dead, the panel has a console.

## 7. An outside service in front (CDN, attack protection)

**When:** thousands of addresses at once; the line is full and the hosting company doesn't filter; or the second attack in a few weeks. It costs money, all traffic passes through another company, and it is a change of the whole set-up. So decide it with the technical contact, on a quiet day if possible. It is a release of its own.

**What must change, in this order.** With such a service in front, every visitor seems to come from *its* addresses. Without the first two steps all limits would count all people as one, and lists of allowed networks would be wrong.

1. **The web server** (`deploy/vps/caddy/Caddyfile`): trust the service's published address ranges (`trusted_proxies`) and take the visitor's address from its header. Only from those ranges, never from everybody.
2. **The CRM** (`src/lib/server/client-ip.ts`; its comment says why): read the visitor's address as step 1 now hands it on. Sign-in limits, limits for forms, the limit for people who aren't signed in, API keys' address lists and a workspace's allowed networks all depend on it. Test each of them.
3. **The limit of §4:** take it off, or the service itself is refused.
4. **Close the side door:** let ports 80 and 443 in only from the service's ranges, in `DOCKER-USER`, otherwise an attacker goes on calling the server directly. Ask the hosting company for a new address, because the old one is known.
5. **Clients' own addresses** get their certificates from our web server. Ask the service how it handles addresses that belong to others, before anything is switched.
6. **Check what it might break:** live notifications (connections that stay open), uploads up to 30 MB, calls of voice bots (`/voice-bot/`), messages from providers (no "are you human" page for `/api/`), AI apps (`/mcp`, `/oauth/`).
7. **The website** has its own limits per address, and needs steps 1 and 2 as well.

## 8. Afterwards

1. Take off the blocks of §3 and switch on again what §6 switched off.
2. Check: `/api/health`, a sign-in, a form, a message, a call.
3. Save the lines of §2 before they are overwritten (the containers keep only the newest):

   ```bash
   sudo $DC logs --no-log-prefix --since 24h web | grep '"msg":"signed_out_ceiling"' | sudo tee "/root/attack-$(date +%F).log" > /dev/null
   ```

   The file holds addresses of people: don't put it into a ticket or the repository, and delete it when it isn't needed any more.
4. **Ask the same day whether it has to be reported.** In India, CERT-In wants to hear about attacks of this kind within 6 hours of noticing them. Was any data read or changed? Then clients may have to be told as well.
5. Write into `docs/LEDGER.md`: start, end, what was hit, what helped, what was switched off. No addresses, no names of clients. Correct this guide where it was wrong, and change the status line at the top.
