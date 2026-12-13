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
- The phone chooses Quick or High when it sends the photos. Both use GPU SIFT (`feature-type sift`), ARCore positions in `geo.txt` (`gps-accuracy` 0.08 m), and `matcher-neighbors` so OpenSfM does not match every photo to every other photo.
- Quick is the faster preset: feature and pc quality medium, `matcher-neighbors` 6, `min-num-features` 8000, mesh octree 11, mesh-size 120000, concurrency 8, atlas 4096. On the 526 second 103-photo run, expect roughly 4–6 minutes. Most of the saving is meshing and matching.
- High is the sharper preset: feature and pc quality high, `matcher-neighbors` 12, `min-num-features` 10000, mesh octree 12, mesh-size 300000, concurrency 6, atlas 8192. Expect about 8–12 minutes. Octree 12 is heavier than the old depth 11 / 200000 vertex mesh. The 5 GB GPU is used for SIFT, not for meshing. 65 GB of RAM is the reason depth 12 is allowed. If a High job runs out of memory, use Quick.
- The previous single preset was feature-quality high, pc-quality high, octree 11, mesh-size 200000, no SIFT flag, no neighbor limit, concurrency 4, atlas 4096. That 103-photo job took 526 seconds (OpenSfM 76, dense 83, mesh 239, texture 55).
- There is no GPS. ARCore camera centers go in as `geo.txt` in a local meter frame (`gps-accuracy` 0.2 m) so the mesh keeps a real scale. The phone still lines that mesh up with the scan.
- The textured OBJ (`odm_texturing`) and its JPEG atlas become one GLB. The atlas is capped at 4096 pixels and JPEG-compressed. The mesh is capped around 400,000 triangles and split so each piece has at most 65000 vertices and 16-bit indices. The material is unlit so the photo is not washed out by a second light.

## Where NodeODM stores the task

NodeODM writes the upload to `/var/www/tmp` and then moves it to `/var/www/data/<uuid>/images`. On Docker Desktop that data path used to be `D:\nodeodm-data`. The move then crossed from the Linux container onto the Windows drive and failed (`ENOTDIR`, `ENOENT`, or `Callback was already called`, which restarted NodeODM).

Compose now stores `/var/www/data` on the named volume `nodeodm-data`. The container start script points `/var/www/tmp` at a folder on that same volume, so the move is a rename. The gateway still downloads the finished zip over HTTP from NodeODM. Nothing on `D:\nodeodm-data` has to be copied. Old tasks there can stay.

## Stop and update

The gateway on this PC is a copy of `server\gateway`, currently at `C:\mountain-chicken-gateway`. Copy the updated folder over that copy and leave the existing `.env` in place (`APP_KEY` stays; `NODEODM_DATA` is ignored). Then recreate both containers. Do not add `-v`. That flag would delete the new volume.

```powershell
cd C:\mountain-chicken-gateway
docker compose down
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8787/health
```

`docker compose down` does not delete `D:\nodeodm-data` and does not delete the `nodeodm-data` volume. After this, open the rock on the phone and tap **Retry upload**. The photos are already on the phone.

To pack an existing NodeODM result again (texture and camera pairs) without another 10 minute run, use the gateway job id or its first characters. `?rerun=1` submits the stored photos to NodeODM from scratch.

```powershell
curl -X POST -H "Authorization: Bearer $env:APP_KEY" http://127.0.0.1:8787/v1/jobs/503b9757/repackage
```
