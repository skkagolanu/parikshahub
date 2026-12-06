set -eu
if [ -s /keys/signing ]; then
  DEMO_SECRET=$(cat /keys/signing)
  CALLBACK_SECRET=$(cat /keys/payment)
  DEPARTMENT_SECRET=$(cat /keys/department)
  export DEMO_SECRET CALLBACK_SECRET DEPARTMENT_SECRET
fi
exec "$@"
