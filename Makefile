.PHONY: check test typecheck swift-test install

check: typecheck test swift-test

typecheck:
	npm run typecheck

test:
	npm test

swift-test:
	cd native && swift test

install:
	./native/install
