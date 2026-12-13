#!/bin/sh
# NodeODM moves /var/www/tmp/<uuid> onto /var/www/data/<uuid>/images.
# Those must be the same Linux filesystem or the move becomes a copy.
# /var/www/data is a Docker volume. Point tmp at a directory on that volume.
set -eu
mkdir -p /var/www/data/tmp
if [ ! -L /var/www/tmp ]; then
  rm -rf /var/www/tmp
  ln -s /var/www/data/tmp /var/www/tmp
fi
if [ -x /usr/bin/node ]; then
  exec /usr/bin/node /var/www/index.js
fi
exec node /var/www/index.js
