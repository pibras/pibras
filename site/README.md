# Site canônico — ensaio local

O construtor lê o blob de `schema/mbras.schema.json` do commit
`7c65ff9a99c7d9a086d95ec7a8d28032d4d1efee`, confere seu `$id` e copia os
bytes para `/schema/mbras.schema.json` no site. Não reformata o JSON nem
usa a versão do schema presente no checkout. O histórico Git precisa
conter o commit fixado.

Execute na raiz do repositório com Git e Python 3:

```sh
D=$(mktemp -d)
python3 scripts/build_pages.py "$D/site"
git show 7c65ff9a99c7d9a086d95ec7a8d28032d4d1efee:schema/mbras.schema.json > "$D/original.json"
cmp "$D/original.json" "$D/site/schema/mbras.schema.json"
python3 -m http.server 8765 --bind 127.0.0.1 --directory "$D/site"
```

Em outro terminal, confira as duas rotas e compare o SHA-256 do
schema servido com o exibido pelo construtor:

```sh
curl -fsS -o /dev/null http://127.0.0.1:8765/
SCHEMA=$(mktemp)
curl -fsS http://127.0.0.1:8765/schema/mbras.schema.json -o "$SCHEMA"
shasum -a 256 "$SCHEMA"
```

Somente a saída do construtor deve ser usada como raiz do futuro
deploy do GitHub Pages, não o checkout. Não há workflow de deploy
neste preparo. Mediante autorização separada, preparar a publicação
do artefato estático, verificar e vincular `pibras.ibvi.ai`, atualizar
somente o CNAME desse subdomínio, verificar o certificado e depois
exigir HTTPS. O aceite público deve confirmar HTTP 200 nas duas
rotas com validação TLS e os mesmos bytes no schema.
