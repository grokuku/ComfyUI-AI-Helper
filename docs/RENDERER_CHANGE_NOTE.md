# Changement de rendu des `.edt` (pack ComfyUI-AI-Helper) — PHASE P1

## Ce qui change

Depuis la PHASE P1, le rendu d'une image éditée par la **brique `holaf-image-editor`**
(`holaf_image_viewer_backend/image_edits.py`, portage Python NORMATIF de
`holaf-lib/js/holaf-image-editor.js`, parité **0 LSB** prouvée par
`tests/test_image_edits_parity.py`) est le **renderer UNIQUE** du pack.

Les **deux** sites d'appel du pack passent par l'adaptateur
`holaf_image_viewer_backend/edit_renderer.py` :

  * `logic._create_thumbnail_blocking` (vignettes) ;
  * `routes/export_routes.py` (`prepare_export_route`, export d'image).

L'ancien noyau `logic.apply_edits_to_image` n'est plus appelé par le rendu de
production ; il reste présent le temps de la transition (tests de
non-régression `tests/test_edit_schema_v2.py` et `tests/test_crop_standalone.py`).

## Conséquence pour les `.edt` DÉJÀ existants

Le rendu diffère de l'ancien (noyaux Pillow) :

| Aspect | Ancien rendu | Nouveau rendu (brique) |
|---|---|---|
| Pivot du contraste | moyenne de l'image | **128 fixe** |
| Flou | `GaussianBlur` (flottant) | **box blur entier** séparable (`(sum + k//2) // k`) |
| Netteté | `UnsharpMask` | unsharp entier, rayon box 3×3 |
| Teinte | conversion HSV Pillow | LUT entière (1/1536 de tour) |
| Vignette | numpy flottant | formule entière (`isqrt`, rdiff) |
| Arrondi | flottant | **half-up** partout |

**Aucune image n'avait été éditée** par l'utilisateur au moment de la bascule
(décision actée) : le changement de rendu est donc assumé sans migration de
contenu. Les `.edt` sont relus sans perte par `logic._migrate_edit_data`.

## Remise à zéro des vignettes des médias édités

`thumb_hash_for_path(path_canon) = sha1(path_canon)` est **inchangé** (épinglé par
`tests/test_thumbnail_invalidation.py`) : sans action, les vignettes déjà
générées par l'ancien rendu resteraient servies. Levier d'invalidation déjà
utilisé par `save_edits_route` et consommé par le worker de vignettes :

```sql
UPDATE images
   SET thumbnail_status = 0, thumbnail_priority_score = 1000
 WHERE has_edit_file = 1
```

Exposé par la route **one-shot idempotente** :

```
POST /holaf/images/edits/reset-thumbnails
→ {"status": "ok", "reset": <nombre de lignes remises en file>}
```

(implémentation : `holaf_image_viewer_backend/routes/edit_routes.py`,
`reset_edit_thumbnails_route`).
