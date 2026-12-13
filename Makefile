.PHONY: check test typecheck swift-test lab-test install

check: typecheck test swift-test

typecheck:
	npm run typecheck

test:
	npm test

swift-test:
	cd native && swift test

install:
	./native/install

# Isolated test discovery so each lab resolves its own local modules.
lab-test:
	@set -e; for area in bridge document vm; do \
		(cd native/proof/lab/$$area && python3 -B -m unittest -q); \
	done
