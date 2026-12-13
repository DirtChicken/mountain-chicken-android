# High detail gateway

This is the service the phone talks to. It checks the app key, stores the photos and their ARCore poses, and asks NodeODM (GPU) to build a textured mesh. NodeODM is not published on the network. Only port **8787** is.

The PC in this setup is Windows 11 at `192.168.1.147`, with Docker Desktop and a Quadro P2000. The phone reaches that address on the home LAN, or through UniFi Teleport when it is away. NodeODM keeps each task on a Linux Docker volume (`nodeodm-data`), not on `D:\`.

## One-time setup

1. Install Docker Desktop with the WSL2 engine, and the NVIDIA driver for the Quadro P2000. In Docker Desktop, turn on GPU support (Settings, Resources, WSL integration, and confirm `docker run --gpus all nvidia/cuda:12.0.0-base-ubuntu22.04 nvidia-smi` can see the P2000).
2. Open PowerShell in this folder (`server\gateway`).
3. Create the env file and set a long random key. The phone must use the same key.

```powershell
cd C:\path\to\mountain-chicken-android\server\gateway
copy .env.example .env
notepad .env
```

Set `APP_KEY` to that secret. Leave `NODEODM_URL` as `http://nodeodm:3000` so the gateway uses the container started by Compose, not a port on the host. Do not point NodeODM at `D:\nodeodm-data`. That Windows folder made NodeODM's upload move fail.

4. Stop the NodeODM container you already run on `127.0.0.1:3000`. The P2000 can only feed one GPU container, and Compose starts its own. Publishing 3000 is no longer needed.

```powershell
docker ps
docker stop <the-nodeodm-container-name>
```

5. Build and start both containers. Only 8787 is published.

```powershell
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8787/health
```

`/health` does not need the key. A healthy reply looks like `{"ok":true,"service":"mountain-chicken-gateway","nodeodm":"up"}`. The first `nodeodm: "down"` just means the GPU container is still starting. Check again in a minute. Logs:

```powershell
docker compose logs -f gateway
docker compose logs -f nodeodm
```

6. Allow the phone onto port 8787, and only on the private network profile. Do not use the Public profile.

```powershell
New-NetFirewallRule -DisplayName "Mountain Chicken gateway" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -Profile Private
Get-NetConnectionProfile
```

The LAN adapter and the Teleport adapter should say `Private`. If Teleport is `Public`, set that adapter to Private in Windows (Settings, Network, the Teleport adapter, network profile Private) and run the firewall command again. Do not add a Public rule.

## Phone

In the app, open Settings. Server URL `http://192.168.1.147:8787`. App key is the same `APP_KEY`. Leave "Wait for Wi-Fi or VPN" on. At home the phone is on Wi-Fi. Away from home, connect UniFi Teleport first. The upload starts when the gateway's health check answers, which is how a VPN over cellular is allowed through.

## What the gateway does

- `Authorization: Bearer <APP_KEY>` on every route except `/health`.
- Photos upload in chunks (`Content-Range: bytes start-end/total`). A dropped upload continues from the last byte.
- Each photo can include an ARCore pose and intrinsics. Those are stored as `poses.json`. A `geo.txt` in a local meter frame is also sent to NodeODM as a camera prior. The phone still computes the final scale, rotation, and translation from NodeODM's camera positions, so holds stay on the rough scan.
- The phone chooses Quick or High when it sends the photos. Both use GPU SIFT (`feature-type sift`) and `matcher-neighbors`. ARCore intrinsics are not passed to NodeODM. Version 3.6.2 strips every quote out of an option value, so a `cameras` JSON string becomes invalid and a filename is rejected.
- `geo.txt` is easting, northing, altitude as `x, -z, y` from ARCore. That keeps a right-handed frame. `gps-accuracy` is 0.5 m so bundle adjustment can move off a rough prior. The phone still lines the finished mesh up with the scan.
- Quick: feature-quality high, pc-quality high, `matcher-neighbors` 6, `min-num-features` 12000, mesh octree 11, mesh-size 250000, concurrency 8, atlas 4096.
- High: feature-quality ultra, pc-quality ultra (depth maps at the photo size), `matcher-neighbors` 12, `min-num-features` 16000, mesh octree 11, mesh-size 600000, concurrency 6, atlas 8192. Octree 11 is smoother and more connected than 12. `pc-filter` stays 2.5 (a smaller value removes more outliers). `use-3dmesh` stays on: a 2.5D mesh is one sheet and cannot hold overhangs on a boulder. SMRF is a ground filter for a DTM, not the rock mesh, so it is left off.
- When the phone sends the coverage-dome centre and radius, `auto-boundary` is off. After NodeODM finishes, the gateway crops the textured mesh to that cylinder in the corrected geo frame and keeps about 4 cm of floor under the rock. With no dome, `auto-boundary` stays on. A failed job can be started again with `POST /v1/jobs/<id>/reprocess`.
- A photo with no 16-number pose is left out of the NodeODM task. `POST /v1/jobs/<id>/reprocess` starts a stuck job from the photos already stored. The id can be a unique prefix.
- The textured OBJ and its JPEG atlas become one GLB. Texture `v` is flipped into glTF. Edge collapse brings a large mesh down to about 400,000 triangles without breaking it into pieces, and each corner keeps its UV. The JPEG is the atlas pixels with no gamma darkening. The material is lit and carries normals. The mesh is split so each piece has at most 65000 vertices and 16-bit indices.
- `shots.geojson` points are EPSG:4326 degrees, because `geo.txt` is a local tmerc at lon 0, lat 0. They convert back with `deg * pi/180 * R`, and longitude is scaled by cos(latitude of the origin). ODM's `WGS84 UTM` geo file is not that projection and is ignored. A fit is untrusted when the scale is outside 0.5–2 or the error is over 15 cm (or 5% of the camera span, if that is larger). `POST /v1/jobs/<id>/repackage` packs the stored `odm-all.zip` again and does not rerun NodeODM. Its `seconds` is the time that repack took.
- Before simplification, and again after it, vertices within 4 mm are snapped together. Islands under 2% of the largest position-welded piece, or under 3 cm, are dropped. UV seams stay separate corners. This runs before the mesh is split for the phone.

## Where NodeODM stores the task

NodeODM writes the upload to `/var/www/tmp` and then moves it to `/var/www/data/<uuid>/images`. On Docker Desktop that data path used to be `D:\nodeodm-data`. The move then crossed from the Linux container onto the Windows drive and failed (`ENOTDIR`, `ENOENT`, or `Callback was already called`, which restarted NodeODM).

Compose now stores `/var/www/data` on the named volume `nodeodm-data`. The container start script points `/var/www/tmp` at a folder on that same volume, so the move is a rename. The gateway still downloads the finished zip over HTTP from NodeODM. Nothing on `D:\nodeodm-data` has to be copied. Old tasks there can stay.

## Stop and update

The gateway on this PC is a copy of `server\gateway`, currently at `C:\mountain-chicken-gateway`. Copy `server\gateway\src` over `C:\mountain-chicken-gateway\src`. Do not copy or edit `.env`. Do not run `docker compose down -v`. That `-v` deletes the NodeODM volume `mountain-chicken-gateway_nodeodm-data`.

```powershell
cd C:\mountain-chicken-gateway
docker compose up -d --build gateway
curl http://127.0.0.1:8787/health
```

To start a job that already has its photos but never reached NodeODM (the last photo had no pose), use reprocess. Photos without a pose are left out.

```powershell
curl -X POST -H "Authorization: Bearer $env:APP_KEY" "http://127.0.0.1:8787/v1/jobs/40ac1329/reprocess?preset=high"
curl -X POST -H "Authorization: Bearer $env:APP_KEY" "http://127.0.0.1:8787/v1/jobs/0d73bbe2/reprocess?preset=high"
```

To pack an existing NodeODM result again without another run, use repackage. `?rerun=1` submits the stored photos from scratch.

```powershell
curl -X POST -H "Authorization: Bearer $env:APP_KEY" http://127.0.0.1:8787/v1/jobs/503b9757/repackage
```
