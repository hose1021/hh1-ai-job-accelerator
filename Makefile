.PHONY: commit push

commit:
	git add -A
	git commit -m "$(if $(m),$(m),Update)"
	git push

push:
	git push
